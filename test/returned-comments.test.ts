// The owner decided that copied comments and votes come back after "Start comments".
// Ways to fail: a comment that was removed after the copy shows before the press, to a
// guest, a member or through an old receipt; the owner cannot clean up first, or can do
// more than that; the press loses or changes a copied row, or counts a vote twice; a
// press from an earlier return opens this one.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { publicSongs } from "../services/community-public.ts";
import { HELD_WORK } from "../services/return-hold.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { plansFolder, returnFiles, returnPermit } from "./fixtures/return-files.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

test("copied comments and votes wait for the owner, who can clean up first, and then count as they were", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-comments-"));
  const copy = join(folder, "copy.sqlite"), original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config, origin, operator, member, reader, song, control } = await discussionSite(original);
  const { communityId } = config, { postId } = song;
  type Account = typeof member;
  type Page = { viewer: { access: string } | null; score: number; viewerVote: string | null; voteVersion: number; commentCount: number;
    canRemoveOthers?: boolean; comments: { id: string; parentId: string | null; body: string; authorId: string; score: number; moderation: string | null }[] };
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  function site(db: DatabaseSync, returnId?: string, files = returnFiles(returnId
    ? { schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId } : undefined)) {
    const DB = sqliteD1(db) as unknown as D1Database;
    const env = { DB, COMMUNITY_NAME: "Discussion", SONG_ENGAGEMENT: verify, UPGRADE_HOLD: plansFolder(files) } as CommunityEnv;
    const path = (post: string) => "/posts/" + post + "/engagement";
    const guest = (suffix = "", post = postId) => communityFetch(new Request(origin + "/api/public" + path(post) + suffix), env, ports);
    const signed = ({ headers, authorId }: Account, action?: object, requestId: string = crypto.randomUUID(), post = postId) =>
      communityFetch(new Request(origin + "/api" + path(post), action
        ? { method: "POST", headers, body: JSON.stringify({ communityId, authorId, requestId, ...action }) } : { headers }), env, ports);
    const block = ({ headers }: Account, author: string) => communityFetch(new Request(`${origin}/api/profile/operator/block/${author}`,
      { method: "POST", headers, body: JSON.stringify({ blocked: true }) }), env, ports);
    const read = ({ headers }: Account, suffix: string, post = postId) =>
      communityFetch(new Request(origin + "/api" + path(post) + suffix, { headers }), env, ports);
    return { DB, guest, signed, read, block };
  }
  async function ok<T = Page>(pending: Promise<Response>) {
    const response = await pending;
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as T;
  }
  const saved = async (pending: Promise<Response>) => (await ok<{ targetId: string }>(pending)).targetId;
  async function held(pending: Promise<Response>, label: string) {
    const response = await pending;
    assert.deepEqual([response.status, await response.json()], [503, { error: "song_discussion_temporarily_unavailable" }], label);
  }
  const vote = (value: string | null, version: number, commentId: string | null = null) => ({ kind: "vote", commentId, vote: value, version });
  const tables = ["song_comments", "song_commands", "song_votes", "song_participants"];
  const discussion = (db: DatabaseSync) => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })));

  const live = site(original), writing = crypto.randomUUID(), removed = { kind: "comment", parentId: null, body: "Remove this line" };
  const parent = await saved(live.signed(member, removed, writing));
  const reply = await saved(live.signed(reader, { kind: "comment", parentId: parent, body: "Keep this reply" }));
  const voting = crypto.randomUUID();
  await saved(live.signed(member, vote("up", 0), voting));
  await saved(live.signed(reader, vote("up", 0)));
  await saved(live.signed(member, vote("up", 0, reply)));
  await saved(live.signed(member, vote("up", 0), undefined, control.postId));
  const copied = discussion(original);
  await backup(original, copy);
  // After the copy the owner removes the comment, and a member takes a vote back.
  await saved(live.signed(operator, { kind: "remove", commentId: parent }));
  await saved(live.signed(reader, vote(null, 1)));
  original.close();

  const enter = (db: DatabaseSync, role: string, account: Account): Account => {
    const token = hashText(role + crypto.randomUUID()).slice(2);
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .run(hashText(token), communityId, origin, role, role, account.headers["x-csrf-token"], Date.now() + 300_000);
    return { ...account, headers: { ...account.headers, cookie: "__Host-community_session=" + token } };
  };
  const press = (db: DatabaseSync, returnId: string, work = "comments") =>
    db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)").run(`communityReturn:${returnId}:${work}`, "{}");
  const shown = (page: Page) => [page.score, page.commentCount, page.comments.map(c => [c.id, c.parentId, c.authorId, c.body, c.score])];
  const everything = [2, 2, [[parent, null, member.authorId, "Remove this line", 0], [reply, parent, reader.authorId, "Keep this reply", 1]]] as const;

  async function closed(db: DatabaseSync, returnId: string) {
    const returned = site(db, returnId), [owner, someone] = [enter(db, "operator", operator), enter(db, "member", member)];
    const before = discussion(db);
    assert.equal((await publicSongs(returned.DB, config, ports.publicReads!)).length, 2, "the songs themselves are there");
    for (const suffix of ["", "?view=vote", "?cursor=" + parent]) await held(returned.guest(suffix), "guest " + suffix);
    await held(returned.guest("?view=vote", control.postId), "a song with votes only");
    await held(returned.signed(someone), "member");
    for (const [action, request] of [[removed, writing], [vote("up", 0), voting], [vote("down", 1), undefined],
      [{ kind: "comment", parentId: parent, body: "Late reply" }, undefined], [{ kind: "delete", commentId: parent }, undefined],
      [{ ...removed, verification: "open" }, undefined]] as const)
      await held(returned.signed(someone, action, request), JSON.stringify(action));
    // The owner reads and cleans up. Writing and voting wait for the owner too.
    const page = await ok(returned.signed(owner));
    assert.deepEqual(shown(page), [0, 2, everything[2].map(row => [...row.slice(0, 4), 0])], "comments, and no votes");
    assert.deepEqual([page.viewerVote, page.voteVersion], [null, 0]);
    assert.deepEqual([page.canRemoveOthers, page.comments.map(c => c.moderation)], [true, ["remove", "remove"]]);
    await held(returned.signed(owner, { ...removed, body: "Owner writes" }), "owner writes");
    await held(returned.signed(owner, vote("up", 0)), "owner votes");
    await held(returned.signed(owner, vote("up", 0, reply)), "owner votes on a comment");
    await held(returned.read(owner, "?view=vote"), "owner reads votes");
    await held(returned.read(owner, "?view=vote", control.postId), "owner reads votes of a song without comments");
    // Without its record, or with the one of another copy, the same stays closed.
    for (const files of [returnFiles(undefined, returnPermit({ copySha256: "c".repeat(64) })),
      returnFiles({ schema: "pirate.community-return-hold/1", copySha256: "d".repeat(64), returnId }, returnPermit({ copySha256: "c".repeat(64) }))]) {
      const lost = site(db, returnId, files);
      await held(lost.guest("?view=vote"), "guest without the record");
      await held(lost.read(someone, "?view=vote"), "member without the record");
      await held(lost.read(owner, "?view=vote"), "owner without the record");
      await held(lost.signed(someone, vote("down", 1)), "vote without the record");
      assert.equal((await ok(lost.signed(owner))).score, 0);
    }
    assert.deepEqual(discussion(db), before);
    return { returned, owner, someone };
  }

  settleCommunity(copy);
  const db = new DatabaseSync(copy);
  try {
    assert.equal(db.prepare("SELECT 1 FROM community_sessions").get(), undefined);
    assert.deepEqual(discussion(db), copied, "the return changes no row");
    const first = "a".repeat(64);
    await closed(db, first);
    for (const work of HELD_WORK.filter(work => work !== "comments")) press(db, first, work);
    const { returned, someone } = await closed(db, first);
    press(db, first);
    assert.deepEqual(shown(await ok(returned.guest())), everything);
    assert.equal((await ok(returned.guest("?view=vote", control.postId))).score, 1);
    const mine = await ok(returned.signed(someone));
    assert.deepEqual([mine.viewer?.access, mine.viewerVote, mine.voteVersion], ["verified", "up", 1]);
    // An old tab repeats what the copy already has. It is answered and counts once.
    assert.equal(await saved(returned.signed(someone, removed, writing)), parent);
    assert.equal(await saved(returned.signed(someone, vote("up", 0), voting)), postId);
    assert.deepEqual(discussion(db), copied);
    assert.equal((await returned.signed(someone, vote("up", 0))).status, 409);
    await saved(returned.signed(someone, vote("down", 1)));
    await saved(returned.signed(someone, { kind: "comment", parentId: reply, body: "Written here" }));
    const later = await ok(returned.guest());
    assert.deepEqual([later.score, later.commentCount], [0, 3]);
  } finally { db.close(); }

  // The same community returns once more. The press of the earlier return does not count.
  const again = join(folder, "again.sqlite"), source = new DatabaseSync(copy);
  source.exec("DELETE FROM song_comments WHERE body='Written here'; DELETE FROM song_votes");
  for (const row of copied[2]!) source.prepare("INSERT INTO song_votes VALUES(?,?,?,?,?,?)").run(...Object.values(row));
  await backup(source, again);
  source.close();
  settleCommunity(again);
  const next = new DatabaseSync(again);
  try {
    const second = "b".repeat(64), { returned, owner, someone } = await closed(next, second);
    assert.equal(await saved(returned.signed(owner, { kind: "remove", commentId: parent })), parent);
    assert.equal((await returned.block(owner, reader.authorId)).status, 200);
    await held(returned.guest(), "still closed after cleaning up");
    press(next, second);
    const page = await ok(returned.guest());
    assert.deepEqual([page.score, page.commentCount, page.comments], [1, 0, []], "neither the removed comment nor the blocked reader");
    assert.equal((await returned.signed(someone, removed, writing)).status, 200, "a receipt alone brings nothing back");
    assert.equal((await ok(returned.guest())).commentCount, 0);
  } finally { next.close(); }
});

test("until the start the owner's wallet is enough to remove comments, and for nothing else", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { ports, config: { communityId }, origin, operator, member, song } = await discussionSite(db);
  const path = "/api/posts/" + song.postId + "/engagement", returnId = "a".repeat(64);
  // The owner never proved to be human here.
  const verify: SongVerification = async scope => scope.accountId === "operator" ? null
    : { ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 };
  const site = (back: boolean) => {
    const env = { DB: sqliteD1(db) as unknown as D1Database, COMMUNITY_NAME: "Discussion", SONG_ENGAGEMENT: verify,
      UPGRADE_HOLD: plansFolder(returnFiles(back ? { schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId } : undefined)) } as CommunityEnv;
    return async ({ headers, authorId }: typeof member, action?: object | string, requestId: string = crypto.randomUUID()) => {
      const response = await communityFetch(new Request(origin + path + (typeof action === "string" ? action : ""), typeof action === "object"
        ? { method: "POST", headers, body: JSON.stringify({ communityId, authorId, requestId, ...action }) } : { headers }), env, ports);
      return [response.status, await response.json()] as [number, any];
    };
  };
  const comment = { kind: "comment", parentId: null, body: "First" }, vote = { kind: "vote", commentId: null, vote: "up", version: 0 };
  const ordinary = site(false), returned = site(true);
  const [first, second] = [(await ordinary(member, comment))[1].targetId, (await ordinary(member, { ...comment, body: "Second" }))[1].targetId];
  const remove = { kind: "remove", commentId: first }, requestId = crypto.randomUUID();
  const asked = [403, { error: "verification_required" }], held = [503, { error: "song_discussion_temporarily_unavailable" }];
  assert.deepEqual(await ordinary(operator, remove), asked, "an ordinary site asks for the proof");

  const [status, page] = await returned(operator);
  assert.deepEqual([status, page.canRemoveOthers, page.comments.map((c: { id: string; moderation: string }) => [c.id, c.moderation])],
    [200, true, [[first, "remove"], [second, "remove"]]]);
  for (const action of [comment, vote, { ...comment, verification: "open" }, "?view=vote"]) assert.deepEqual(await returned(operator, action), held);
  assert.deepEqual(await returned(member, remove), [403, { error: "song_operator_required" }]);
  const receipt = `?receipt=${requestId}&kind=remove&commentId=${first}&communityId=${communityId}&authorId=${operator.authorId}`;
  assert.deepEqual(await returned(operator, receipt), [200, {}], "no receipt yet");
  for (let i = 0; i < 2; i++) assert.deepEqual(await returned(operator, remove, requestId), [200, { requestId, targetId: first }]);
  assert.equal((await returned(operator, receipt))[1].targetId, first);
  assert.deepEqual((await returned(operator))[1].comments.map((c: { id: string }) => c.id), [second]);
  for (const table of ["song_participants", "song_memberships"])
    assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE account_id='operator'`).get(), undefined, "removing makes nobody a member");

  db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'{}')").run(`communityReturn:${returnId}:comments`);
  assert.deepEqual(await returned(operator, { ...remove, commentId: second }), asked);
  const [, open] = await returned(operator);
  assert.deepEqual([open.viewer.access, open.canRemoveOthers, open.commentCount], ["verify", undefined, 1]);
});

test("after the press copied votes count for each song by itself, and before it none is shown", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-votes-"));
  const original = new DatabaseSync(":memory:"), early = join(folder, "early.sqlite"), later = join(folder, "later.sqlite");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config: { communityId }, origin, member, song, control } = await discussionSite(original);
  const { authorId } = member;
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  function access(db: DatabaseSync, headers = member.headers, returnId?: string) {
    const env = { DB: sqliteD1(db) as unknown as D1Database, COMMUNITY_NAME: "Discussion", UPGRADE_HOLD: plansFolder(returnFiles(returnId
      ? { schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId } : undefined)) } as CommunityEnv;
    const path = (post: string) => "/posts/" + post + "/engagement";
    return {
      guest: (post: string, suffix = "") =>
        communityFetch(new Request(origin + "/api/public" + path(post) + suffix), env, ports),
      read: (post: string, suffix = "") =>
        communityFetch(new Request(origin + "/api" + path(post) + suffix, { headers }), { ...env, SONG_ENGAGEMENT: verify }, ports),
      send: (post: string, action: object, requestId = crypto.randomUUID()) =>
        communityFetch(new Request(origin + "/api" + path(post), { method: "POST", headers,
          body: JSON.stringify({ communityId, authorId, requestId, ...action }) }), { ...env, SONG_ENGAGEMENT: verify }, ports),
    };
  }
  async function success(pending: Promise<Response>) {
    const response = await pending;
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as Record<string, unknown>;
  }
  const up = { kind: "vote", commentId: null, vote: "up", version: 0 }, down = { ...up, vote: "down", version: 1 };
  const comment = { kind: "comment", parentId: null, body: "Copied thread" }, id = crypto.randomUUID();
  const live = access(original);
  const root = await success(live.send(song.postId, comment, id));
  await success(live.send(song.postId, { ...up, commentId: root.targetId }));
  await success(live.send(song.postId, up));
  // The earlier copy predates the second publication. Index its fixture receipt only after return.
  const publication = original.prepare("DELETE FROM public_post_revisions WHERE post_id=? RETURNING *").get(control.postId)!;
  original.prepare("UPDATE chain_scan_state SET next_block='3',checkpoint_hash=?").run(song.blockHash);
  function publish(db: DatabaseSync) {
    db.prepare("INSERT INTO public_post_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(...Object.values(publication));
    db.prepare("UPDATE chain_scan_state SET next_block='4',checkpoint_hash=?").run(control.blockHash);
  }
  await backup(original, early);
  publish(original);
  await success(live.send(control.postId, up));
  // Only another community has a copied comment on this post ID.
  original.prepare(`INSERT INTO song_comments(id,community_id,post_id,account_id,created_at,body)
    VALUES(?,?,?,'member',1,'Other community')`).run(hashText("foreign").slice(2), hashText("elsewhere"), control.postId);
  await backup(original, later);
  original.close();

  const closed = async (pending: Promise<Response>) => {
    const response = await pending;
    assert.deepEqual([response.status, await response.json()], [503, { error: "song_discussion_temporarily_unavailable" }]);
  };
  const votes = "?view=vote", viewer = { authorId, access: "verified" };
  for (const file of [early, later]) {
    settleCommunity(file);
    const db = new DatabaseSync(file);
    try {
      if (file === early) publish(db);
      const token = hashText(crypto.randomUUID()).slice(2);
      db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
        .run(hashText(token), communityId, origin, member.headers["x-csrf-token"], Date.now() + 300_000);
      const returned = access(db, { ...member.headers, cookie: "__Host-community_session=" + token }, "a".repeat(64));
      for (const { postId } of [song, control]) for (const suffix of ["", votes]) {
        await closed(returned.guest(postId, suffix));
        await closed(returned.read(postId, suffix));
        await closed(returned.send(postId, down));
      }
      db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'{}')").run(`communityReturn:${"a".repeat(64)}:comments`);
      const postId = control.postId, existing = file === later;
      assert.deepEqual(await success(returned.guest(postId)), {
        communityId, postId, viewer: null, score: existing ? 1 : 0, viewerVote: null, voteVersion: 0,
        commentCount: 0, comments: [], nextCursor: null,
      });
      const before = await success(returned.read(postId));
      assert.deepEqual([before.viewer, before.viewerVote, before.voteVersion], [viewer, existing ? "up" : null, existing ? 1 : 0]);
      assert.equal((await success(returned.send(postId, existing ? down : up))).targetId, postId);
      const first = await success(returned.send(postId, { ...comment, body: "First local comment" }));
      const page = await success(returned.guest(postId));
      assert.deepEqual([page.score, page.commentCount], [existing ? -1 : 1, 1]);
      assert.deepEqual((page.comments as { id: string; body: string }[]).map(c => [c.id, c.body]),
        [[first.targetId, "First local comment"]]);

      if (existing) {
        const postId = song.postId, request = crypto.randomUUID();
        assert.deepEqual(await success(returned.guest(postId, votes)),
          { communityId, postId, viewer: null, score: 1, viewerVote: null, voteVersion: 0 });
        assert.deepEqual(await success(returned.read(postId, votes)),
          { communityId, postId, viewer, score: 1, viewerVote: "up", voteVersion: 1 });
        assert.equal((await returned.guest(postId, votes + "&cursor=" + "0".repeat(64))).status, 400);
        assert.equal((await returned.send(postId, down, id)).status, 409);
        assert.equal((await returned.send(postId, up)).status, 409);
        const receipt = await success(returned.send(postId, down, request));
        assert.deepEqual(receipt, { requestId: request, targetId: postId });
        assert.deepEqual(await success(returned.send(postId, down, request)), receipt);
        assert.deepEqual(await success(returned.read(postId, votes)),
          { communityId, postId, viewer, score: -1, viewerVote: "down", voteVersion: 2 });
        const thread = await success(returned.guest(postId));
        assert.deepEqual([thread.score, (thread.comments as { id: string; score: number }[]).map(c => [c.id, c.score])],
          [-1, [[root.targetId, 1]]]);
        db.exec("INSERT INTO karaoke_state(key,value) VALUES('blocked:member','1')");
        assert.equal((await success(returned.guest(postId, votes))).score, 0);
        assert.equal((await returned.send(postId, { ...up, version: 2 })).status, 403);
      }
    } finally {
      db.close();
    }
    settleCommunity(file);
    const again = new DatabaseSync(file);
    try {
      for (const { postId } of [song, control]) {
        // The next return has its own record, so the earlier press does not count.
        await closed(access(again, member.headers, "b".repeat(64)).guest(postId, votes));
        await closed(access(again, member.headers, "b".repeat(64)).guest(postId));
      }
    } finally {
      again.close();
    }
  }
});

test("durable return evidence withholds song votes across public, ordinary, named and vote-only reads without affecting restarts", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-song-votes-"));
  const copy = join(folder, "copy.sqlite"), normal = join(folder, "normal.sqlite");
  const original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config, origin, member, song, control } = await discussionSite(original);
  const { communityId } = config, { authorId } = member;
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
  const memberWallet = "0x" + "6".repeat(40);
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  const up = { kind: "vote", commentId: null, vote: "up", version: 0 };
  const withdraw = { kind: "vote", commentId: null, vote: null, version: 1 };
  const absentHold = { fetch: async () => new Response(null, { status: 404 }) } as unknown as Fetcher;

  function client(db: DatabaseSync, upgradeHold: Fetcher, headers = member.headers, namedToken?: string) {
    const env = { DB: sqliteD1(db) as unknown as D1Database, COMMUNITY_NAME: "Discussion", UPGRADE_HOLD: upgradeHold } as CommunityEnv;
    const path = (post: string) => "/posts/" + post + "/engagement";
    return {
      guest: (post: string, suffix = "") =>
        communityFetch(new Request(origin + "/api/public" + path(post) + suffix), env, ports),
      ordinary: (post: string, suffix = "") =>
        communityFetch(new Request(origin + "/api" + path(post) + suffix, { headers }), { ...env, SONG_ENGAGEMENT: verify }, ports),
      named: (post: string, suffix = "") =>
        communityFetch(new Request(origin + "/api/named/actions" + path(post) + suffix, {
          headers: { origin: namedOrigin, authorization: "Bearer " + namedToken },
        }), { ...env, SONG_ENGAGEMENT: verify }, namedPorts),
      send: (post: string, action: object, requestId = crypto.randomUUID()) =>
        communityFetch(new Request(origin + "/api" + path(post), {
          method: "POST", headers, body: JSON.stringify({ communityId, authorId, requestId, ...action }),
        }), { ...env, SONG_ENGAGEMENT: verify }, ports),
    };
  }
  function seedSessions(db: DatabaseSync, label: string) {
    const ordinaryToken = hashText("ordinary-" + label).slice(2);
    const namedToken = hashText("named-" + label).slice(2);
    const until = Date.now() + 300_000;
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
      .run(hashText(ordinaryToken), communityId, origin, member.headers["x-csrf-token"], until);
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
      .run(hashText(namedToken), communityId, namedScope, `until:${until}:${memberWallet}`, until);
    return { headers: { ...member.headers, cookie: "__Host-community_session=" + ordinaryToken }, namedToken };
  }

  // Commented song and vote-only song both hold upvotes at copy time.
  const live = client(original, absentHold);
  for (const [postId, action] of [
    [song.postId, { kind: "comment", parentId: null, body: "Copied comment" }],
    [song.postId, up],
    [control.postId, up],
  ] as const) assert.equal((await live.send(postId, action)).status, 200);
  await backup(original, copy);
  // After the copy, the member withdraws the upvote on the vote-only song.
  assert.equal((await live.send(control.postId, withdraw)).status, 200);
  await backup(original, normal);
  original.close();

  // Ordinary restart without return files keeps exact authoritative scores.
  const restarted = new DatabaseSync(normal);
  try {
    const { headers, namedToken } = seedSessions(restarted, "restart");
    const ok = client(restarted, absentHold, headers, namedToken);
    for (const read of [
      () => ok.guest(control.postId),
      () => ok.guest(control.postId, "?view=vote"),
      () => ok.ordinary(control.postId, "?view=vote"),
      () => ok.named(control.postId, "?view=vote"),
    ]) {
      const response = await read();
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json() as { score: number }).score, 0);
    }
    const kept = await ok.guest(song.postId, "?view=vote");
    assert.equal(kept.status, 200);
    assert.equal((await kept.json() as { score: number }).score, 1);
  } finally {
    restarted.close();
  }

  settleCommunity(copy);
  const returnId = "b".repeat(64);
  const holdBody = { schema: "pirate.community-return-hold/1", copySha256: "c".repeat(64), returnId };
  const modes: [string, Fetcher][] = [
    ["return-hold", { fetch: async (url: string) => url.endsWith("/" + RETURN_HOLD)
      ? Response.json(holdBody) : new Response(null, { status: 404 }) } as unknown as Fetcher],
    ["return-permit-only", { fetch: async (url: string) => url.endsWith("/web2-return.json")
      ? Response.json({ schema: "pirate.community-return/1" }) : new Response(null, { status: 404 }) } as unknown as Fetcher],
    ["corrupt-return-hold", { fetch: async () => Response.json({ bad: true }) } as unknown as Fetcher],
    ["unreadable-hold", { fetch: async () => { throw new Error("unreadable"); } } as unknown as Fetcher],
  ];
  const restored = new DatabaseSync(copy);
  try {
    // Releases for broadcasts, payouts and drawings must not release song votes.
    for (const work of HELD_WORK.filter(work => work !== "comments"))
      restored.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)")
        .run(`communityReturn:${returnId}:${work}`, JSON.stringify({ releasedAt: Date.now() }));
    const beforeVotes = restored.prepare("SELECT * FROM song_votes ORDER BY rowid").all();
    const { headers, namedToken } = seedSessions(restored, "returned");
    async function expectHeld(pending: Promise<Response>, label: string) {
      const response = await pending;
      assert.equal(response.status, 503, label);
      assert.equal(response.headers.get("cache-control"), "no-store", label);
      assert.deepEqual(await response.json(), { error: "song_discussion_temporarily_unavailable" }, label);
    }
    for (const [label, hold] of modes) {
      const returned = client(restored, hold, headers, namedToken);
      for (const postId of [song.postId, control.postId]) {
        await expectHeld(returned.guest(postId), `${label}:guest:${postId}`);
        await expectHeld(returned.guest(postId, "?view=vote"), `${label}:guest-vote:${postId}`);
        await expectHeld(returned.ordinary(postId), `${label}:ordinary:${postId}`);
        await expectHeld(returned.ordinary(postId, "?view=vote"), `${label}:ordinary-vote:${postId}`);
        await expectHeld(returned.named(postId), `${label}:named:${postId}`);
        await expectHeld(returned.named(postId, "?view=vote"), `${label}:named-vote:${postId}`);
        await expectHeld(returned.send(postId, withdraw), `${label}:post:${postId}`);
      }
    }
    assert.deepEqual(restored.prepare("SELECT * FROM song_votes ORDER BY rowid").all(), beforeVotes);
    // Even with zero copied votes or uninstalled tables, a returned site must not claim zero.
    restored.exec("DELETE FROM song_votes; DROP TABLE song_memberships; DROP TABLE song_commands;");
    const emptyReturned = client(restored, modes[0]![1], headers, namedToken);
    await expectHeld(emptyReturned.guest(control.postId), "empty-guest");
    await expectHeld(emptyReturned.guest(control.postId, "?view=vote"), "empty-guest-vote");
    await expectHeld(emptyReturned.named(control.postId, "?view=vote"), "empty-named-vote");
  } finally {
    restored.close();
  }
});
