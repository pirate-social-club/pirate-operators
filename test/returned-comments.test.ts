// A stopped copy can predate an acknowledged removal. Guard against a
// refused remove, a missing post mistaken for redaction, and lost replies.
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
import { discussionSite } from "./fixtures/returned-comments.ts";

test("returning an older copy must not republish a removed comment on a readable song", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-comments-"));
  const copy = join(folder, "before.sqlite"), original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config, origin, operator, member, reader, song, control } = await discussionSite(original);
  const { communityId } = config, { postId } = song;
  const path = "/posts/" + postId + "/engagement";
  // Guests read without a verifier or a cookie.
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  function site(db: DatabaseSync) {
    const DB = sqliteD1(db) as unknown as D1Database;
    const env = { DB, COMMUNITY_NAME: "Discussion" } as CommunityEnv;
    const guestResponse = (suffix = "") => communityFetch(new Request(origin + "/api/public" + path + suffix), env, ports);
    const signed = ({ headers, authorId }: typeof member, action?: object, requestId = crypto.randomUUID()) =>
      communityFetch(new Request(origin + "/api" + path, action
        ? { method: "POST", headers, body: JSON.stringify({ communityId, authorId, requestId, ...action }) }
        : { headers }), { ...env, SONG_ENGAGEMENT: verify }, ports);
    return {
      guestResponse, signed,
      async intact() {
        const posts = await publicSongs(DB, config, ports.publicReads!);
        assert.deepEqual(posts.map(({ post, transactionHash }) => [post.postId, post.title, transactionHash]), [
          [control.postId, "Other track", control.transactionHash], [postId, "Discussion track", song.transactionHash],
        ]);
      },
      async guest() {
        const response = await guestResponse();
        assert.equal(response.status, 200, await response.clone().text());
        const page = await response.json() as { viewer: unknown; communityId: string; postId: string; commentCount: number;
          comments: { id: string; parentId: string | null; body: string; authorId: string }[]; nextCursor: string | null };
        assert.deepEqual([page.viewer, page.communityId, page.postId, page.nextCursor], [null, communityId, postId, null]);
        assert.equal(page.commentCount, page.comments.length);
        return page;
      },
      async write(account: typeof member, action: object, requestId = crypto.randomUUID()) {
        const response = await signed(account, action, requestId);
        assert.equal(response.status, 200, await response.clone().text());
        const receipt = await response.json() as { requestId: string; targetId: string };
        assert.equal(receipt.requestId, requestId);
        assert.match(receipt.targetId, /^[0-9a-f]{64}$/);
        return receipt.targetId;
      },
    };
  }

  const live = site(original), removed = "Remove this line", kept = "Keep this reply";
  const requestId = crypto.randomUUID(), comment = { kind: "comment", parentId: null, body: removed };
  const parent = await live.write(member, comment, requestId);
  const reply = await live.write(reader, { kind: "comment", parentId: parent, body: kept });
  await live.intact();
  assert.deepEqual((await live.guest()).comments.map(c => [c.id, c.parentId, c.authorId, c.body]), [
    [parent, null, member.authorId, removed], [reply, parent, reader.authorId, kept],
  ]);
  const discussion = (db: DatabaseSync) => ["song_comments", "song_commands", "song_votes", "song_participants"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const copied = discussion(original);
  await backup(original, copy);

  assert.equal(await live.write(operator, { kind: "remove", commentId: parent }), parent);
  await live.intact();
  assert.deepEqual((await live.guest()).comments.map(c => [c.id, c.parentId, c.authorId, c.body]), [
    [reply, null, reader.authorId, kept],
  ]);
  const normal = join(folder, "normal.sqlite");
  await backup(original, normal);
  original.close();

  // An ordinary restart still serves the exact surviving reply.
  const restarted = new DatabaseSync(normal);
  try {
    assert.deepEqual((await site(restarted).guest()).comments.map(c => [c.id, c.parentId, c.authorId, c.body]), [
      [reply, null, reader.authorId, kept],
    ]);
  } finally {
    restarted.close();
  }

  async function held(pending: Promise<Response>) {
    const response = await pending;
    const page = await response.json();
    assert.equal(JSON.stringify(page).includes(removed), false, "the old copy exposed the removed text to a guest");
    assert.equal(response.status, 503);
    assert.deepEqual(page, { error: "song_discussion_temporarily_unavailable" });
  }
  for (const phase of ["return", "restart", "repeat return"]) {
    if (phase !== "restart") settleCommunity(copy);
    const restored = new DatabaseSync(copy);
    try {
      const returned = site(restored);
      await returned.intact();
      await held(returned.guestResponse());
      await held(returned.guestResponse("?cursor=" + parent));
      if (phase !== "restart") {
        assert.equal(restored.prepare("SELECT 1 FROM community_sessions").get(), undefined);
        // A fresh session must not turn a copied receipt or parent ID into permission.
        const token = hashText(phase).slice(2);
        restored.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
          .run(hashText(token), communityId, origin, member.headers["x-csrf-token"], Date.now() + 300_000);
        const account = { ...member, headers: { ...member.headers, cookie: "__Host-community_session=" + token } };
        await held(returned.signed(account));
        await held(returned.signed(account, comment, requestId));
        await held(returned.signed(account, { kind: "comment", parentId: parent, body: "Late reply" }));
        await held(returned.signed(account, { kind: "vote", commentId: reply, vote: "up", version: 0 }));
        await held(returned.signed(account, { kind: "delete", commentId: parent }));
        await held(returned.signed(account, { ...comment, verification: "open" }));
      }
      assert.deepEqual(discussion(restored), copied, phase);
    } finally {
      restored.close();
    }
  }
});

test("a return holds only copied threads and keeps song votes independent", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-votes-"));
  const original = new DatabaseSync(":memory:"), early = join(folder, "early.sqlite"), later = join(folder, "later.sqlite");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config: { communityId }, origin, member, song, control } = await discussionSite(original);
  const { authorId } = member;
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  function access(db: DatabaseSync, headers = member.headers) {
    const env = { DB: sqliteD1(db) as unknown as D1Database, COMMUNITY_NAME: "Discussion" } as CommunityEnv;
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

  const votes = "?view=vote", viewer = { authorId, access: "verified" };
  for (const file of [early, later]) {
    settleCommunity(file);
    const db = new DatabaseSync(file);
    try {
      if (file === early) publish(db);
      const token = hashText(crypto.randomUUID()).slice(2);
      db.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
        .run(hashText(token), communityId, origin, member.headers["x-csrf-token"], Date.now() + 300_000);
      const returned = access(db, { ...member.headers, cookie: "__Host-community_session=" + token });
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
        assert.equal((await returned.guest(postId)).status, 503);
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
        const response = await access(again).guest(postId);
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "song_discussion_temporarily_unavailable" });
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
    // Ordinary return releases for broadcasts, payouts and drawings must not release song votes.
    for (const work of HELD_WORK)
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
