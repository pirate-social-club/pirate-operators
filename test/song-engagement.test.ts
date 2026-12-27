import assert from "node:assert/strict";
import test from "node:test";
import type { SongVerification } from "../services/song-engagement.ts";
import { communityFetch } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Miniflare } from "miniflare";
import { hashJson, hashText, token } from "../packages/community/common.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { publicRead } from "../packages/community/member-reads.ts";

interface View {
  participation?: boolean;
  viewer: { authorId: string; access: string } | null;
  viewerVote: string | null;
  voteVersion: number;
  score: number;
  commentCount: number;
  comments: { id: string; body: string; parentId: string | null; moderation: string | null;
    score: number; voteVersion: number; viewerVote: string | null }[];
  nextCursor: string | null;
}

async function success<T = View>(pending: Promise<Response>) {
  const response = await pending;
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json() as Promise<T>;
}
const persistence = (dir: string) => new Miniflare({
  modules: true, script: "export default {fetch(){throw Error('unused')}}",
  compatibilityDate: "2026-08-06", d1Databases: ["DB"], d1Persist: dir, r2Buckets: ["MEDIA"],
});

const pages = ["https://community.hns1", "https://community.eth", "https://community.eth.gateway.invalid"];

test("a published song has one public thread without private viewer state", { timeout: 180_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "song-thread-"));
  let runtime = persistence(join(dir, "original"));
  t.after(async () => {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({ runtime, http: true, memberOrigins: pages, authorizationVersion: 2 });
  t.after(f.close);
  const { fetch: call, configuration } = f.application;
  const { communityId } = configuration();
  const poster = await f.login();
  await f.publish(poster);
  const feed = await call("/api/feed");
  assert.equal(feed.status, 200, await feed.clone().text());
  const { posts } = await feed.json() as { posts: { manifest: { postId: string } }[] };
  const { postId } = posts[0].manifest;
  const publicPath = "/api/public/posts/" + postId + "/engagement";
  const anonymous = await call(publicPath, { headers: { cookie: poster.cookie } });
  assert.equal(anonymous.status, 200, await anonymous.clone().text());
  assert.equal(anonymous.headers.get("access-control-allow-origin"), "*");
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
  assert.deepEqual(await anonymous.json(), {
    communityId, postId, viewer: null, score: 0, viewerVote: null, voteVersion: 0,
    commentCount: 0, comments: [], nextCursor: null,
  });
  const path = "/api/posts/" + postId + "/engagement";
  const { db, env, deployment } = f.application;
  const reader = await f.login("other"), owner = await f.login("controller");
  const read = (account: typeof poster, suffix = "") => success(call(path + suffix, { headers: { cookie: account.cookie } }));
  const author = (await read(poster)).viewer!;
  const second = (await read(reader)).viewer!;
  const controller = (await read(owner)).viewer!;
  assert.equal(author.access, "unavailable");
  const request = (authorId: string, action: object) => ({ communityId, authorId, requestId: crypto.randomUUID(), ...action });
  const vote = (vote: "up" | "down" | null, version: number, commentId: string | null = null) =>
    ({ kind: "vote", commentId, vote, version });
  const comment = (body: string, parentId: string | null = null) => ({ kind: "comment", parentId, body });
  const send = (account: typeof poster, command: object, target = path) =>
    account.write(target, "POST", JSON.stringify(command), { "content-type": "application/json" });
  const write = (account: typeof poster, command: { requestId: string }) =>
    success<{ requestId: string; targetId: string }>(send(account, command));
  const up = request(author.authorId, vote("up", 0));
  assert.equal((await send(poster, up)).status, 503);
  let available = true, checks = 0;
  const ready = Object.assign(async () => { checks++; return null; }, {
    available: (community: string) => available && community === communityId,
  });
  env.SONG_ENGAGEMENT = ready;
  const guest = (origin = deployment.origin) => success(call(publicPath, { headers: { origin, cookie: poster.cookie } }));
  assert.ok(!(await guest()).participation);
  delete env.SONG_ENGAGEMENT;
  const schema = await readFile("packages/community/song-engagement.sql", "utf8");
  await db.batch(schema.split(";").map(part => part.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  assert.equal((await send(poster, up)).status, 503);
  assert.ok(!(await guest()).participation);
  await t.test("verification cannot open with no service", async () => {
    assert.equal((await send(poster, { ...up, verification: "open" })).status, 503);
  });
  await t.test("only an enabled page invites a guest without checking an account", async () => {
    env.SONG_ENGAGEMENT = ready;
    for (const origin of [deployment.origin, ...pages]) {
      const view = await guest(origin);
      assert.deepEqual([view.viewer, view.participation], [null, true]);
    }
    assert.ok(!(await guest("https://wrong.invalid")).participation);
    assert.equal(checks, 0);
    available = false;
    assert.ok(!(await guest()).participation);
    assert.equal((await send(poster, up)).status, 503);
    assert.equal(checks, 0);
  });
  const accountId = await db.prepare("SELECT account_id FROM community_accounts WHERE author_id=?")
    .bind(author.authorId).first<string>("account_id");
  assert.ok(accountId);
  env.SONG_ENGAGEMENT = async () => null;
  assert.equal((await read(poster)).viewer?.access, "verify");
  assert.equal((await send(poster, up)).status, 403);
  env.SONG_ENGAGEMENT = async scope => ({ ...scope, accountId: "another", expiresAt: Date.now() + 60_000, subject: hashText("opaque") });
  assert.equal((await send(poster, up)).status, 503);
  env.SONG_ENGAGEMENT = async scope => ({ ...scope, action: "read", expiresAt: Date.now() + 60_000, subject: hashText("opaque") });
  assert.equal((await send(poster, up)).status, 503);
  env.SONG_ENGAGEMENT = async () => { throw Error("service offline"); };
  assert.equal((await read(poster)).viewer?.access, "unavailable");
  let collision = false;
  // Simulated provider only. No launch URL, claim or client attestation.
  const verify: SongVerification = async scope => ({
    ...scope, expiresAt: Date.now() + 60_000, subject: hashText(collision ? accountId : scope.accountId),
  });
  env.SONG_ENGAGEMENT = verify;
  assert.equal((await read(poster)).viewer?.access, "verified");
  assert.equal((await send(reader, up)).status, 403);
  assert.equal((await send(poster, { ...up, communityId: hashText("elsewhere") })).status, 409);
  assert.equal((await send(poster, up, path.replace(postId, hashText("unknown")))).status, 404);
  assert.equal((await call(path, { method: "POST", headers: { cookie: poster.cookie, origin: deployment.origin,
    "content-type": "application/json" }, body: JSON.stringify(up) })).status, 403);
  assert.equal((await call(path)).status, 401);
  const ack = { requestId: up.requestId, targetId: postId };
  assert.deepEqual(await Promise.all([write(poster, up), write(poster, up)]), [ack, ack]);
  const down = request(second.authorId, vote("down", 0));
  collision = true;
  assert.equal((await read(reader)).viewer?.access, "blocked");
  assert.equal((await send(reader, down)).status, 409);
  collision = false;
  await write(reader, down);
  const first = await read(poster), other = await read(reader);
  assert.deepEqual([first.score, first.viewerVote, first.voteVersion, other.viewerVote, other.voteVersion],
    [0, "up", 1, "down", 1]);
  assert.equal((await send(poster, { ...up, vote: "down" })).status, 409);
  assert.equal((await send(poster, request(author.authorId, vote(null, 0)))).status, 409);
  const competing = await Promise.all(["up", "down"].map(choice =>
    send(poster, request(author.authorId, vote(choice as "up" | "down", 1)))));
  assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
  await write(poster, request(author.authorId, vote(null, 2)));
  assert.deepEqual(await write(poster, up), ack);
  const cleared = await read(poster);
  assert.deepEqual([cleared.score, cleared.viewerVote, cleared.voteVersion], [-1, null, 3]);

  for (const invalid of ["  ", "🎵".repeat(1001)])
    assert.equal((await send(poster, request(author.authorId, comment(invalid)))).status, 400);
  const original = request(author.authorId, comment("  first  "));
  const [root, repeated] = await Promise.all([write(poster, original), write(poster, original)]);
  assert.deepEqual(root, repeated);
  const reply = request(second.authorId, comment("🎵".repeat(1000), root.targetId));
  // Drop the first reply. Recovery must use the same command and target.
  assert.equal((await send(reader, reply)).status, 200);
  const response = await write(reader, reply);
  assert.equal((await send(reader, { ...reply, body: "changed" })).status, 409);
  await write(reader, request(second.authorId, vote("up", 0, root.targetId)));
  const thread = await read(reader);
  assert.deepEqual(thread.comments.map(row => [row.id, row.parentId, row.body, row.moderation]), [
    [root.targetId, null, "first", null], [response.targetId, root.targetId, "🎵".repeat(1000), "delete"],
  ]);
  assert.deepEqual([thread.comments[0].score, thread.comments[0].voteVersion, thread.comments[0].viewerVote], [1, 1, "up"]);
  const published = await success(call(publicPath, { headers: { cookie: reader.cookie } }));
  assert.deepEqual([published.viewer, published.viewerVote, published.voteVersion, published.commentCount], [null, null, 0, 2]);
  assert.ok(published.comments.every(row => row.viewerVote === null && !row.voteVersion && !row.moderation));
  for (const secret of [accountId, hashText(accountId), poster.session.mossAddress])
    assert.ok(!JSON.stringify([published, thread, first]).includes(secret));
  assert.equal((await read(owner)).comments[0].moderation, "remove");
  assert.equal((await send(reader, request(second.authorId, { kind: "delete", commentId: root.targetId }))).status, 403);
  assert.equal((await send(poster, request(author.authorId, { kind: "remove", commentId: response.targetId }))).status, 403);
  // A pre-existing named session uses the very same identity as the cookie.
  for (const [index, page] of pages.entries()) {
    const bearer = token(), at = Date.now() + 300_000;
    await db.prepare(`INSERT INTO community_sessions
      SELECT ?, community_id, ?, account_id, binding_id, ?, ? FROM community_sessions WHERE session_hash=?`)
      .bind(hashText(bearer), "named-member:" + hashJson([deployment.planId, configuration(), page]),
        "until:" + at + ":" + poster.session.mossAddress, at, hashText(poster.cookie.split("=")[1])).run();
    const headers = { origin: page, authorization: "Bearer " + bearer };
    const named = "/api/named/actions/" + path.slice(5);
    const view = await call(named, { headers });
    assert.equal(view.headers.get("access-control-allow-origin"), page);
    assert.deepEqual(await success(Promise.resolve(view)), await read(poster));
    assert.deepEqual(await success(call(named, { method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(original) })), root);
    if (index === 0) {
      const snapshot = () => db.prepare(`SELECT
        (SELECT count(*) FROM song_commands) AS receipts,
        (SELECT count(*) FROM song_participants) AS participants,
        (SELECT count(*) FROM song_comments) AS comments,
        (SELECT body FROM song_comments WHERE id=?) AS original`).bind(root.targetId).first();
      for (const [change, expected] of [
        ["controller", 403], ["page", 403], ["generation", 403], ["scope", 409],
        ["unavailable", 503], ["cancel", 409], ["expiry", 503],
      ] as const) {
        await t.test("pending command loses authority on " + change, async () => {
          const before = await snapshot(), abort = new AbortController();
          const current = structuredClone(configuration());
          const ordinary = change === "controller" || change === "cancel" || change === "expiry";
          const command = change === "controller"
            ? request(controller.authorId, { kind: "remove", commentId: root.targetId })
            : request(ordinary ? controller.authorId : author.authorId, comment("pending"));
          let checked = false, time = Date.now();
          env.SONG_ENGAGEMENT = async scope => {
            checked = true;
            if (change === "controller") current.controller = current.publisher;
            if (change === "page") current.app.memberOrigins = pages.slice(1);
            if (change === "generation") current.configurationRevision++;
            if (change === "scope") current.app.label += " changed";
            if (change === "cancel") abort.abort();
            return { ...scope, subject: hashText(scope.accountId), expiresAt: time + 1000 };
          };
          const authority = async () => {
            if (checked && change === "expiry") time += 1000;
            return current;
          };
          const result = await communityFetch(new Request(deployment.origin + (ordinary ? path : named), {
            method: "POST", signal: abort.signal, body: JSON.stringify(command),
            headers: { "content-type": "application/json", ...(ordinary
              ? { origin: deployment.origin, cookie: owner.cookie, "x-csrf-token": owner.session.csrf } : headers) },
          }), env, {
            configuration: authority, freshConfiguration: authority, settledConfiguration: authority,
            onlySlow: () => checked && change === "unavailable", now: () => time,
            verifyLogin: async () => assert.fail("unexpected login"),
            creatorHealth: async () => assert.fail("unexpected creator service"),
          });
          assert.ok(checked, await result.clone().text());
          assert.deepEqual(await snapshot(), before, change + " must not commit a command or effect");
          assert.equal(result.status, expected);
        });
      }
      env.SONG_ENGAGEMENT = verify;
    }
    const change = request(author.authorId, vote(index === 1 ? "down" : "up", 3 + index));
    assert.deepEqual(await success(call(named, { method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(change) })), { requestId: change.requestId, targetId: postId });
    assert.equal((await read(poster)).voteVersion, 4 + index);
    assert.equal((await call(named, { headers: { ...headers, origin: "https://wrong.invalid" } })).status, 403);
    assert.equal((await call(named + "?other=1", { headers })).status, 404);
  }
  const beforeBlock = await read(reader);
  assert.equal(beforeBlock.score, 0);
  await db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(blockKey(accountId)).run();
  assert.equal((await read(poster)).viewer?.access, "blocked");
  assert.equal((await send(poster, up)).status, 403);
  const hidden = await success(call(publicPath));
  assert.deepEqual([hidden.score, hidden.commentCount, hidden.comments[0].parentId], [-1, 1, null]);
  await db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(accountId)).run();

  // Close the store, copy its durable files and use only the returned copy.
  await runtime.dispose();
  await cp(join(dir, "original"), join(dir, "returned"), { recursive: true });
  runtime = persistence(join(dir, "returned"));
  env.DB = await runtime.getD1Database("DB");
  env.MEDIA = await runtime.getR2Bucket("MEDIA") as unknown as R2Bucket;
  assert.deepEqual(await read(reader), beforeBlock);
  assert.deepEqual(await write(reader, reply), response);
  const remove = request(controller.authorId, { kind: "remove", commentId: response.targetId });
  await write(owner, remove);
  await write(owner, remove);
  assert.deepEqual(await write(reader, reply), response);
  assert.equal((await send(reader, request(second.authorId, comment("late", response.targetId)))).status, 409);
  const erase = request(author.authorId, { kind: "delete", commentId: root.targetId });
  await write(poster, erase);
  await write(poster, original);
  assert.equal((await read(reader)).commentCount, 0);
  for (let index = 0; index < 26; index++)
    await write(reader, request(second.authorId, comment("row " + index)));
  const page = await success(call(publicPath));
  assert.equal(page.comments.length, 25);
  assert.ok(page.nextCursor);
  const cursor = "?cursor=" + page.nextCursor;
  assert.ok(publicRead(publicPath + cursor));
  await write(reader, request(second.authorId, { kind: "delete", commentId: page.comments.at(-1)!.id }));
  assert.deepEqual((await read(reader, cursor)).comments.map(row => row.body), ["row 25"]);
  const transient = await f.login("other");
  env.SONG_ENGAGEMENT = async (scope, signal) => {
    await env.DB.prepare("DELETE FROM community_sessions WHERE session_hash=?")
      .bind(hashText(transient.cookie.split("=")[1])).run();
    return verify(scope, signal);
  };
  assert.equal((await send(transient, request(second.authorId, comment("session ended")))).status, 401);
  env.SONG_ENGAGEMENT = verify;
  assert.equal((await read(reader)).commentCount, 25);
  const withdrawal = await owner.write("/api/operator/songs/" + postId + "/withdraw", "POST", "{}",
    { "content-type": "application/json" });
  assert.equal(withdrawal.status, 200, await withdrawal.clone().text());
  assert.equal((await call(publicPath)).status, 404);
  assert.equal((await send(reader, reply)).status, 404);
  assert.equal((await send(poster, request(author.authorId, comment("late")))).status, 404);
  t.diagnostic("One persisted thread, two voters, three named origins, returned database and withdrawal checked");
});
