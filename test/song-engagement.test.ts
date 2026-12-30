import assert from "node:assert/strict";
import test from "node:test";
import { decrypt, encrypt } from "../packages/rewards/very-transport.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import { rewardProgramScope } from "../packages/rewards/validation.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import { proofFixture } from "./very-fixture.ts";
import type { RewardVerificationProvider } from "../packages/rewards/contracts.ts";
import { songEngagementScope, songVerification } from "../services/song-verification.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { communityFetch } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Miniflare } from "miniflare";
import { CommunityError, hashJson, hashText, token } from "../packages/community/common.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { publicRead } from "../packages/community/member-reads.ts";

interface View {
  canRemoveOthers?: boolean;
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
  const guest = (origin: string = deployment.origin) => success(call(publicPath, { headers: { origin, cookie: poster.cookie } }));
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
    const unavailable = await communityFetch(new Request(deployment.origin + publicPath), env, {
      configuration: async () => { throw new CommunityError("community_authority_unavailable", 503); },
      verifyLogin: async () => assert.fail("unexpected login"),
      creatorHealth: async () => assert.fail("unexpected creator service"),
    });
    assert.equal(unavailable.status, 503);
    assert.ok(!(await unavailable.json() as View).participation);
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
  assert.equal("canRemoveOthers" in published, false);
  assert.equal("canRemoveOthers" in await read(owner, "?view=vote"), false);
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
  // Even an empty private page distinguishes a verified controller from another member.
  assert.equal((await read(owner)).canRemoveOthers, true);
  assert.equal((await read(reader)).canRemoveOthers, false);
  for (let index = 0; index < 26; index++)
    await write(reader, request(second.authorId, comment("row " + index)));
  env.SONG_ENGAGEMENT = Object.assign(verify, { available: () => true });
  const page = await success(call(publicPath));
  assert.equal(page.comments.length, 25);
  assert.ok(page.nextCursor);
  const cursor = "?cursor=" + page.nextCursor;
  assert.ok(publicRead(publicPath + cursor));
  const tail = await success(call(publicPath + cursor));
  assert.deepEqual([tail.participation, tail.viewer, tail.comments.map(row => row.body)], [true, null, ["row 25"]]);
  await t.test("only the verified actor can read an exact deletion receipt, without repeating the change", async () => {
    const query = (requestId: string, kind: string, commentId: string, authorId: string) =>
      `?receipt=${requestId}&kind=${kind}&commentId=${commentId}&communityId=${communityId}&authorId=${authorId}`;
    const lookup = (actor: typeof poster, suffix: string) => call(path + suffix, { headers: { cookie: actor.cookie } });
    const deletion = query(erase.requestId, "delete", root.targetId, author.authorId);
    const removal = query(remove.requestId, "remove", response.targetId, controller.authorId);
    const expected = { communityId, postId, authorId: author.authorId, requestId: erase.requestId,
      kind: "delete", targetId: root.targetId };
    assert.deepEqual(await success(lookup(poster, deletion)), expected);
    assert.deepEqual(await success(lookup(owner, removal)), { communityId, postId, authorId: controller.authorId,
      requestId: remove.requestId, kind: "remove", targetId: response.targetId });
    assert.equal((await lookup(reader, deletion)).status, 403);
    assert.equal((await lookup(poster, removal.replace(controller.authorId, author.authorId))).status, 403);
    assert.equal((await lookup(poster, deletion.replace(communityId, hashText("other community")))).status, 409);
    assert.equal((await call(path + deletion)).status, 401);
    assert.equal((await call(publicPath + deletion)).status, 400);
    assert.equal((await send(poster, erase, path + deletion)).status, 400);
    assert.equal((await lookup(poster, deletion + "&view=vote")).status, 400);
    for (const [actor, suffix] of [
      [reader, deletion.replace(author.authorId, second.authorId)],
      [poster, deletion.replace(root.targetId, response.targetId)],
      [owner, removal.replace("kind=remove", "kind=delete")],
      [owner, query(crypto.randomUUID(), "remove", page.comments[0].id, controller.authorId)],
    ] as const) assert.deepEqual(await success(lookup(actor, suffix)), {});
    assert.equal((await read(reader)).comments[0].id, page.comments[0].id);

    // The original moderator is still signed in, but loses authority during verification.
    const current = structuredClone(configuration());
    env.SONG_ENGAGEMENT = async (scope, signal) => {
      current.controller = current.publisher;
      return verify(scope, signal);
    };
    const duringChange = (suffix: string) => communityFetch(new Request(deployment.origin + path + suffix, {
      headers: { cookie: owner.cookie },
    }), env, {
      configuration: async () => current, freshConfiguration: async () => current,
      settledConfiguration: async () => current,
      verifyLogin: async () => assert.fail("unexpected login"),
      creatorHealth: async () => assert.fail("unexpected creator service"),
    });
    const changed = await duringChange(removal);
    assert.equal(changed.status, 403);
    assert.equal((await changed.json() as { error: string }).error, "song_operator_required");
    current.controller = configuration().controller;
    const revoked = await success(duringChange(cursor));
    assert.equal(revoked.viewer?.access, "verified");
    assert.equal(revoked.canRemoveOthers, false);
    assert.equal(revoked.comments[0].moderation, null);
    env.SONG_ENGAGEMENT = verify;

    const state = "communityReturn:songComments:" + communityId + ":" + postId;
    await env.DB.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(state).run();
    assert.equal((await lookup(owner, removal)).status, 503);
    await env.DB.prepare("DELETE FROM karaoke_state WHERE key=?").bind(state).run();
    await env.DB.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(blockKey(accountId)).run();
    assert.equal((await lookup(poster, deletion)).status, 403);
    await env.DB.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(accountId)).run();
    env.SONG_ENGAGEMENT = async () => null;
    assert.equal((await lookup(poster, deletion)).status, 403);
    env.SONG_ENGAGEMENT = async scope => ({ ...scope, subject: hashText(scope.accountId), expiresAt: 0 });
    assert.equal((await lookup(poster, deletion)).status, 503);
    const expiring = await f.login();
    env.SONG_ENGAGEMENT = async (scope, signal) => {
      await env.DB.prepare("UPDATE community_sessions SET expires_at=0 WHERE session_hash=?")
        .bind(hashText(expiring.cookie.split("=")[1])).run();
      return verify(scope, signal);
    };
    assert.equal((await lookup(expiring, deletion)).status, 401);
    env.SONG_ENGAGEMENT = verify;
    assert.deepEqual(await success(lookup(poster, deletion)), expected);
  });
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

test("an isolated song challenge requires return and authenticated readback", { timeout: 180_000 }, async t => {
  const f = await web2FirstSongFixture({ http: true, memberOrigins: pages, authorizationVersion: 2 });
  t.after(f.close);
  const { fetch: call, env, db, configuration, deployment } = f.application;
  const { communityId } = configuration();
  const poster = await f.login(), reader = await f.login("other"), owner = await f.login("controller");
  await f.publish(poster);
  const feed = await call("/api/feed");
  assert.equal(feed.status, 200);
  const { posts } = await feed.json() as { posts: { manifest: { postId: string } }[] };
  const { postId } = posts[0].manifest;
  const path = "/api/posts/" + postId + "/engagement", publicPath = "/api/public/" + path.slice(5);
  const schema = await readFile("packages/community/song-engagement.sql", "utf8");
  await db.batch(schema.split(";").map(part => part.trim()).filter(Boolean).map(sql => db.prepare(sql)));

  let time = Date.now(), enabled = true;
  const opens: Parameters<RewardVerificationProvider["open"]>[] = [];
  const polls: Parameters<RewardVerificationProvider["subject"]>[] = [];
  let answer: () => Promise<string | null> = async () => null;
  const fixture: RewardVerificationProvider = {
    async open(...args) {
      opens.push(args);
      return { id: "session-" + opens.length, launchUrl: "fixture://verify/" + opens.length };
    },
    async subject(...args) { polls.push(args); return answer(); },
  };
  const profile = { appId: "fixture-engagement", purpose: "song-engagement" as const, communityId,
    scope: songEngagementScope(communityId), enabled: () => enabled };
  const guest = () => success(call(publicPath));
  for (const invalid of [{ scope: "" }, { scope: "123" }, { appId: "" },
    { purpose: "prize" }, { communityId: hashText("elsewhere") }]) {
    env.SONG_ENGAGEMENT = songVerification({ ...profile, ...invalid }, fixture, () => time);
    assert.ok(!(await guest()).participation);
  }
  env.SONG_ENGAGEMENT = songVerification(profile, fixture, () => time);
  assert.equal((await guest()).participation, true);
  const ordinary = (account: typeof poster) => ({
    read: () => success(call(path, { headers: { cookie: account.cookie } })),
    send: (command: object) => account.write(path, "POST", JSON.stringify(command), { "content-type": "application/json" }),
  });
  const bearer = token(), at = time + 1_800_000;
  await db.prepare(`INSERT INTO community_sessions
    SELECT ?, community_id, ?, account_id, binding_id, ?, ? FROM community_sessions WHERE session_hash=?`)
    .bind(hashText(bearer), "named-member:" + hashJson([deployment.planId, configuration(), pages[0]]),
      "until:" + at + ":" + owner.session.mossAddress, at, hashText(owner.cookie.split("=")[1])).run();
  const named = "/api/named/actions/" + path.slice(5);
  const headers = { origin: pages[0], authorization: "Bearer " + bearer };
  const member = {
    read: () => success(call(named, { headers })),
    send: (command: object) => call(named, { method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(command) }),
  };
  const first = ordinary(poster), other = ordinary(reader), controller = ordinary(owner);
  const comment = async (client: typeof first) => ({ kind: "comment", parentId: null, body: "fixture",
    requestId: crypto.randomUUID(), communityId, authorId: (await client.read()).viewer!.authorId });
  const command = await comment(first), second = await comment(other), third = await comment(member);
  const step = (client: typeof first, data: object, verification: string) => client.send({ ...data, verification });
  const result = (client: typeof first, data: object, verification: string) =>
    success<{ state: string; launchUrl?: string }>(step(client, data, verification));
  const counts = () => db.prepare(`SELECT (SELECT count(*) FROM song_commands) AS receipts,
    (SELECT count(*) FROM song_participants) AS participants, (SELECT count(*) FROM song_comments) AS comments`).first();
  assert.equal((await first.read()).viewer?.access, "verify");
  assert.deepEqual([opens.length, polls.length], [0, 0]);
  const launch = await result(first, command, "open");
  assert.deepEqual(launch, { state: "pending", launchUrl: "fixture://verify/1" });
  assert.deepEqual(await result(first, command, "open"), launch);
  assert.equal(opens.length, 1);
  const [app, scope, challenge, key, expiresAt] = opens[0];
  assert.equal(app, profile.appId);
  assert.match(scope, /^[1-9][0-9]*$/);
  assert.notEqual(scope, songEngagementScope(hashText("other-community")));
  assert.match(challenge, /^[0-9]+$/);
  assert.ok(BigInt(challenge) < 2n ** 128n);
  assert.equal(key.length, 32);
  assert.ok(expiresAt > time);
  const renewed = ordinary(await f.login());
  assert.equal((await step(renewed, command, "poll")).status, 409);
  assert.equal((await step(other, { ...command, authorId: second.authorId }, "poll")).status, 409);
  assert.equal((await step(first, { ...command, body: "different" }, "poll")).status, 409);
  assert.equal((await step(first, { ...command, subject: "123" }, "poll")).status, 400);
  assert.equal(polls.length, 0);
  assert.deepEqual(await result(first, command, "poll"), { state: "pending" });
  assert.deepEqual(polls[0], ["session-1", key, scope, challenge, expiresAt]);
  assert.equal((await first.send(command)).status, 403);
  const started = Promise.withResolvers<void>(), late = Promise.withResolvers<string>();
  answer = () => { started.resolve(); return late.promise; };
  const pending = step(first, command, "poll");
  await Promise.race([started.promise, pending.then(response => assert.fail("early poll " + response.status))]);
  assert.deepEqual(await result(first, command, "cancel"), { state: "cancelled" });
  late.resolve("123456789");
  assert.equal((await pending).status, 409);
  assert.equal((await first.read()).viewer?.access, "verify");
  for (const mode of ["expired", "error", "malformed", "revoked", "cancelled"]) {
    const draft = await comment(first);
    await result(first, draft, "open");
    answer = async () => {
      if (mode === "expired") time = opens.at(-1)![4];
      if (mode === "error") throw Error("private fixture detail");
      if (mode === "revoked") enabled = false;
      return mode === "malformed" ? "prize-result" : "123456789";
    };
    const returned = await step(first, draft, "poll");
    if (mode === "cancelled") {
      assert.equal(returned.status, 200);
      assert.equal((await first.read()).viewer?.access, "verified");
      await result(first, draft, "cancel");
    } else {
      assert.equal(returned.status, mode === "error" || mode === "malformed" ? 403 : 409, mode);
      assert.ok(!(await returned.text()).includes("private fixture detail"));
    }
    enabled = true;
    assert.equal((await first.read()).viewer?.access, "verify");
    assert.equal((await first.send(draft)).status, 403);
  }
  assert.deepEqual(await counts(), { receipts: 0, participants: 0, comments: 0 });

  for (const [route, client, original, session] of [
    ["ordinary", first, command, poster.cookie.split("=")[1]], ["named", member, third, bearer],
  ] as const) {
    const deadline = await db.prepare("SELECT expires_at FROM community_sessions WHERE session_hash=?")
      .bind(hashText(session)).first<number>("expires_at");
    assert.ok(deadline);
    for (const [state, verification, change, status] of [
      ["pending", "open", "session", 401], ["complete", "poll", "session", 401],
      ["complete", "open", "session", 401], ["pending", "open", "authority", 503],
      ["complete", "poll", "authority", 503], ["pending", "open", "cancel", 409],
      ["complete", "poll", "replace", 409], ["pending", "open", "finish", 200],
      ["pending", "open", "abort", 409], ["complete", "open", "expiry", 409],
      ["complete", "poll", "disable", 409],
    ] as const) {
      await t.test(`${route} retries ${state} ${verification} during ${change}`, async t => {
        const saved = time, abort = new AbortController();
        t.after(() => { time = saved; enabled = true; });
        time = change === "session" ? deadline - 1000 : Date.now();
        const data = { ...original, requestId: crypto.randomUUID() };
        const next = { ...data, requestId: crypto.randomUUID() };
        answer = async () => "123456789";
        const launch = await result(client, data, "open");
        if (state === "complete") assert.deepEqual(await result(client, data, "poll"), { state });
        const before = [opens.length, polls.length];
        // A lost reply can be retrieved unchanged without another provider call.
        assert.deepEqual(await result(client, data, verification), state === "pending" ? launch : { state });
        assert.deepEqual([opens.length, polls.length], before);

        let published = false;
        let concurrent: Awaited<ReturnType<typeof result>> | undefined;
        const response = await communityFetch(new Request(deployment.origin + (route === "named" ? named : path), {
          method: "POST", signal: abort.signal, body: JSON.stringify({ ...data, verification }),
          headers: { "content-type": "application/json", ...(route === "named" ? headers :
            { origin: deployment.origin, cookie: poster.cookie, "x-csrf-token": poster.session.csrf }) },
        }), env, {
          configuration: async () => configuration(), now: () => time,
          freshConfiguration: async () => {
            published = true;
            if (change === "session") time = deadline;
            return configuration();
          },
          settledConfiguration: async () => {
            // Named requests also check authority before reading the publication.
            if (!published) return configuration();
            if (change === "authority") throw new CommunityError("community_authority_unavailable", 503);
            if (change === "cancel") concurrent = await result(client, data, "cancel");
            if (change === "replace") concurrent = await result(client, next, "open");
            if (change === "finish") concurrent = await result(client, data, "poll");
            if (change === "abort") abort.abort();
            if (change === "expiry") time = opens.at(-1)![4];
            if (change === "disable") enabled = false;
            return configuration();
          },
          verifyLogin: async () => assert.fail("unexpected login"),
          creatorHealth: async () => assert.fail("unexpected creator service"),
        });
        assert.ok(published);
        if (change === "session") assert.ok(time === deadline && time < opens.at(-1)![4]);
        assert.equal(response.status, status);
        if (change === "cancel") assert.deepEqual(concurrent, { state: "cancelled" });
        if (change === "replace") assert.deepEqual(await result(client, next, "open"), concurrent);
        if (change === "finish") {
          assert.deepEqual(concurrent, { state: "complete" });
          assert.deepEqual(await response.json(), concurrent);
        }
        assert.deepEqual([opens.length, polls.length],
          [before[0] + Number(change === "replace"), before[1] + Number(change === "finish")]);
      });
    }
  }
  assert.deepEqual(await counts(), { receipts: 0, participants: 0, comments: 0 });

  const prepare = async (client: typeof first, data: typeof command, subject: string) => {
    await result(client, data, "open");
    answer = async () => subject;
    assert.deepEqual(await result(client, data, "poll"), { state: "complete" });
    assert.equal((await client.send(data)).status, 403);
    assert.equal((await client.read()).viewer?.access, "verified");
    assert.equal((await client.send({ ...data, body: "switched" })).status, 403);
    assert.equal((await client.send({ ...data, requestId: crypto.randomUUID() })).status, 403);
  };
  const race = async (a: typeof first, left: typeof command, b: typeof first, right: typeof command) => {
    const results = await Promise.all([a.send(left), b.send(right)]);
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    const [winner, original, loser] = results[0].ok ? [a, left, b] as const : [b, right, a] as const;
    // Discard the reply. The authenticated retry must find the original receipt.
    const retry = await success<{ requestId: string; targetId: string }>(winner.send(original));
    assert.equal(retry.requestId, original.requestId);
    assert.ok((await winner.read()).comments.some(row => row.id === retry.targetId));
    assert.equal((await loser.read()).viewer?.access, "blocked");
    return winner;
  };
  await prepare(first, command, "123456789");
  assert.equal((await renewed.read()).viewer?.access, "verify");
  assert.equal((await renewed.send(command)).status, 403);
  await prepare(other, second, "123456789");
  await race(first, command, other, second);
  assert.deepEqual(await counts(), { receipts: 1, participants: 1, comments: 1 });
  await prepare(member, third, "223456789");
  const fourth = await comment(controller);
  await prepare(controller, fourth, "323456789");
  assert.equal((await call(named, { headers: { ...headers, origin: pages[1] } })).status, 401);
  const winner = await race(member, third, controller, fourth);
  assert.deepEqual(await counts(), { receipts: 2, participants: 2, comments: 2 });
  assert.ok(opens.every(row => row[1] === scope));
  assert.equal(new Set(opens.map(row => row[2])).size, opens.length);
  const thread = await guest();
  assert.deepEqual([thread.viewer, thread.commentCount, thread.participation], [null, 2, true]);
  for (const secret of [scope, challenge, "fixture://", "123456789", "223456789", "323456789", bearer])
    assert.ok(!JSON.stringify(thread).includes(secret));
  const again = ordinary(await f.login("controller"));
  const followUp = await comment(again);
  await prepare(again, followUp, winner === member ? "223456789" : "323456789");
  time = opens.at(-1)![4];
  assert.equal((await again.send(followUp)).status, 403);
  enabled = false;
  assert.ok(!(await guest()).participation);
  assert.equal((await member.read()).viewer?.access, "unavailable");
  assert.equal((await member.send(third)).status, 503);
  assert.deepEqual(await counts(), { receipts: 2, participants: 2, comments: 2 });
  t.diagnostic("Simulated verification only. Two independent binding races each persisted one receipt and comment.");
});

test("the engagement bridge binds each song command across ordinary and named access", { timeout: 180_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "song-bridge-"));
  let runtime = persistence(join(dir, "original"));
  t.after(async () => {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({ runtime, http: true, memberOrigins: pages, authorizationVersion: 2 });
  t.after(f.close);
  const { fetch: call, env, db, configuration, deployment } = f.application;
  const { communityId } = configuration();
  const poster = await f.login();
  await f.publish(poster);
  const feed = await call("/api/feed");
  const { posts } = await feed.json() as { posts: { manifest: { postId: string } }[] };
  const { postId } = posts[0].manifest;
  const path = "/api/posts/" + postId + "/engagement";
  const schema = await readFile("packages/community/song-engagement.sql", "utf8");
  await db.batch(schema.split(";").map(part => part.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  const bearer = token(), at = Date.now() + 300_000;
  await db.prepare(`INSERT INTO community_sessions
    SELECT ?, community_id, ?, account_id, binding_id, ?, ? FROM community_sessions WHERE session_hash=?`)
    .bind(hashText(bearer), "named-member:" + hashJson([deployment.planId, configuration(), pages[0]]),
      "until:" + at + ":" + poster.session.mossAddress, at, hashText(poster.cookie.split("=")[1])).run();
  const headers = { origin: pages[0], authorization: "Bearer " + bearer };
  const named = "/api/named/actions/" + path.slice(5);
  const read = () => success(call(path, { headers: { cookie: poster.cookie } }));
  const guest = () => success(call("/api/public/" + path.slice(5)));
  const send = (data: object) => poster.write(path, "POST", JSON.stringify(data), { "content-type": "application/json" });
  const member = (data: object) => call(named, { method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(data) });
  const identity = { communityId, authorId: (await read()).viewer!.authorId };
  const vote = { ...identity, requestId: crypto.randomUUID(), kind: "vote", vote: "up", version: 0, commentId: null };
  const comment = { ...identity, requestId: crypto.randomUUID(), kind: "comment", parentId: null, body: "after vote" };

  // Only the bridge and hosted verifier are simulated. The client decrypts
  // the launch with the returned key and sends back a deliberately invalid proof.
  let envelope: unknown, returned: unknown, opens = 0, verifies = 0, enabled = true, valid = false;
  const fetcher: typeof fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route.endsWith("/sessions")) {
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline-" + ++opens });
    }
    if (route.endsWith("/session/offline-" + opens))
      return Response.json({ status: "completed", response: returned });
    assert.ok(route.endsWith("/verify"));
    verifies++;
    return Response.json({ status: valid ? "valid" : "invalid" });
  };
  const scope = songEngagementScope(communityId);
  const prize = rewardProgramScope(rewardTestProfile.programId).externalNullifier;
  const bridge = { purpose: "song-engagement", appId: "offline-engagement", scope, communityId, fetcher, enabled: () => enabled };
  env.REWARDS_PROFILE_JSON = JSON.stringify(rewardTestProfile);
  assert.ok(!(await guest()).participation);
  for (const invalid of [{ scope: prize }, { appId: rewardTestProfile.veryAppId }, { scope: "" }, { fetcher: undefined }]) {
    Object.assign(env, { SONG_ENGAGEMENT_VERY: { ...bridge, ...invalid } });
    assert.ok(!(await guest()).participation);
    assert.equal((await send({ ...vote, verification: "open" })).status, 503);
  }
  delete env.REWARDS_PROFILE_JSON;
  Object.assign(env, { SONG_ENGAGEMENT_VERY: bridge });
  assert.equal((await guest()).participation, true);
  assert.deepEqual([opens, verifies], [0, 0]);
  const challenges = new Set<string>();
  const launch = async (post: typeof send, data: object, subject = "7654321", expectedScope = scope) => {
    const answer = await success<{ launchUrl: string }>(post({ ...data, verification: "open" }));
    const params = new URL(answer.launchUrl).searchParams;
    const key = Buffer.from(params.get("key")!, "base64");
    const request = JSON.parse(decrypt(envelope, key));
    assert.equal(request.appId, bridge.appId);
    const options = JSON.parse(request.idpQuery).options;
    assert.equal(options.externalNullifier, scope);
    assert.ok(!challenges.has(options.pseudonym));
    challenges.add(options.pseudonym);
    const proof = JSON.parse(proofFixture(expectedScope, options.pseudonym, subject));
    proof.publicSignals[5] = options.expiredAtLowerBound;
    returned = encrypt(JSON.stringify(proof), key);
    return post({ ...data, verification: "poll" });
  };
  assert.equal((await launch(send, vote, "7654321", prize)).status, 403);
  assert.equal(verifies, 0);
  assert.equal((await launch(send, vote)).status, 403);
  assert.equal(verifies, 1);
  assert.equal((await send(vote)).status, 403);
  valid = true;
  assert.deepEqual(await success(launch(send, vote)), { state: "complete" });
  assert.equal((await send(vote)).status, 403);
  assert.equal((await read()).viewer?.access, "verified");
  assert.equal((await member(vote)).status, 403);
  const receipt = await success(send(vote));
  assert.deepEqual(await success(send(vote)), receipt);
  assert.equal((await read()).score, 1);
  assert.equal((await send(comment)).status, 403);
  assert.equal((await member(comment)).status, 403);
  assert.deepEqual(await success(launch(member, comment)), { state: "complete" });
  const namedRead = () => success(call(named, { headers }));
  assert.equal((await namedRead()).viewer?.access, "verified");
  enabled = false;
  assert.equal((await member(comment)).status, 503);
  enabled = true;
  assert.equal((await member(comment)).status, 403);
  assert.deepEqual(await success(launch(member, comment)), { state: "complete" });
  assert.equal((await namedRead()).viewer?.access, "verified");

  await runtime.dispose();
  await cp(join(dir, "original"), join(dir, "returned"), { recursive: true });
  runtime = persistence(join(dir, "returned"));
  env.DB = await runtime.getD1Database("DB");
  env.MEDIA = await runtime.getR2Bucket("MEDIA") as unknown as R2Bucket;
  assert.equal((await namedRead()).viewer?.access, "verify");
  assert.equal((await member(comment)).status, 403);
  assert.deepEqual(await success(launch(member, comment, "7654322")), { state: "complete" });
  assert.equal((await namedRead()).viewer?.access, "blocked");
  assert.equal((await member(comment)).status, 403);
  assert.deepEqual(await success(member({ ...comment, verification: "cancel" })), { state: "cancelled" });
  assert.deepEqual(await success(launch(member, comment)), { state: "complete" });
  assert.equal((await namedRead()).viewer?.access, "verified");
  await success(member(comment));
  const publicThread = await guest();
  assert.deepEqual([publicThread.viewer, publicThread.score, publicThread.commentCount], [null, 1, 1]);
  assert.deepEqual(await env.DB.prepare(`SELECT (SELECT count(*) FROM song_commands) AS receipts,
    (SELECT count(*) FROM song_participants) AS participants`).first(), { receipts: 2, participants: 1 });
  assert.deepEqual([opens, verifies], [7, 6]);
});

test("the offline verifier rejects both cross-purpose replays even with the right challenge and expiry", async () => {
  const song = songEngagementScope(hashText("offline-community"));
  const prize = rewardProgramScope(rewardTestProfile.programId).externalNullifier;
  assert.notEqual(song, prize);
  for (const [from, to] of [[song, prize], [prize, song]] as const) {
    const key = Buffer.alloc(32), expiry = 2_000_000_000_000;
    const proof = JSON.parse(proofFixture(from, "17"));
    proof.publicSignals[5] = String(expiry / 1000);
    let verifies = 0;
    const provider = rewardVeryProvider(async url => {
      if (String(url).endsWith("/verify")) {
        verifies++;
        return Response.json({ status: "valid" });
      }
      return Response.json({ status: "completed", response: encrypt(JSON.stringify(proof), key) });
    });
    await assert.rejects(provider.subject("offline", key, to, "17", expiry), /proof_binding_mismatch/);
    assert.equal(verifies, 0);
    assert.equal(await provider.subject("offline", key, from, "17", expiry), "12345");
    assert.equal(verifies, 1);
  }
});

test("only the admitted bridge enrolls, reuses a receipt and retires on uncertain custody", { timeout: 180_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "song-admission-"));
  let runtime = persistence(dir);
  t.after(async () => {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({ runtime, http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db, configuration, fetch: call } = f.application;
  const { communityId } = configuration();
  const poster = await f.login();
  await f.publish(poster);
  const { posts } = await (await call("/api/feed")).json() as { posts: { manifest: { postId: string } }[] };
  const path = "/api/posts/" + posts[0].manifest.postId + "/engagement";
  for (const file of ["0019_community_profiles.sql", "0033_song_engagement.sql"]) {
    const sql = await readFile(`apps/community-wizard/infra/migrations/${file}`, "utf8");
    await db.batch(sql.split(";").map(part => part.trim()).filter(Boolean).map(part => db.prepare(part)));
  }
  const read = () => success(call(path, { headers: { cookie: poster.cookie } }));
  const send = (body: object) => poster.write(path, "POST", JSON.stringify(body), { "content-type": "application/json" });
  const comment = { communityId, authorId: (await read()).viewer!.authorId,
    requestId: crypto.randomUUID(), kind: "comment", parentId: null, body: "first" };
  const open = { ...comment, verification: "open" };
  const scope = songEngagementScope(communityId);
  let current = true, envelope: unknown, response: unknown, calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls++;
    if (String(url).endsWith("/sessions")) {
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline" });
    }
    if (String(url).endsWith("/session/offline")) return Response.json({ status: "completed", response });
    assert(String(url).endsWith("/verify"));
    return Response.json({ status: "valid" });
  };
  const binding = { communityId, purpose: "song-engagement", appId: "offline-song", scope, fetcher,
    enabled: () => true, membership: { database: db, current: () => current } };
  env.SONG_ENGAGEMENT_VERY = binding;
  const installed: typeof env & { SONG_ENGAGEMENT_PROFILE_JSON?: string } = env;
  for (const profile of ["", "invalid", ...[true, false].map(enabled => JSON.stringify({
    schema: "pirate.song-engagement/1", enabled, communityId, purpose: binding.purpose, appId: binding.appId, scope,
  }))]) {
    installed.SONG_ENGAGEMENT_PROFILE_JSON = profile;
    assert.equal((await read()).viewer?.access, "unavailable");
    assert.equal((await send(open)).status, 503);
  }
  delete installed.SONG_ENGAGEMENT_PROFILE_JSON;
  env.SONG_ENGAGEMENT_VERY = { ...binding, membership: { database: db, current: () => { throw Error("uncertain"); } } };
  assert.equal((await send(open)).status, 503);
  assert.equal((await send(comment)).status, 503);
  env.REWARDS_PROFILE_JSON = JSON.stringify(rewardTestProfile);
  env.SONG_ENGAGEMENT_VERY = { ...binding, appId: rewardTestProfile.veryAppId };
  assert.equal((await send(open)).status, 503);
  assert.equal(calls, 0);

  env.SONG_ENGAGEMENT_VERY = binding;
  const launch = await success<{ launchUrl: string }>(send(open));
  const key = Buffer.from(new URL(launch.launchUrl).searchParams.get("key")!, "base64");
  const { options } = JSON.parse(JSON.parse(decrypt(envelope, key)).idpQuery);
  const proof = JSON.parse(proofFixture(scope, options.pseudonym));
  proof.publicSignals[5] = options.expiredAtLowerBound;
  response = encrypt(JSON.stringify(proof), key);
  await success(send({ ...comment, verification: "poll" }));
  assert.equal((await send(comment)).status, 403);
  assert.equal((await read()).viewer?.access, "verified");
  assert.equal(await db.prepare("SELECT count(*) AS n FROM song_memberships").first("n"), 0);
  const receipt = await success(send(comment));
  assert.equal(await db.prepare("SELECT active FROM song_memberships WHERE request_id=?").bind(comment.requestId).first("active"), 1);
  // A changed attestation cannot revive a cached verifier, even on the same handle.
  const admitted = binding.membership.current;
  binding.membership.current = () => true;
  assert.equal((await send(comment)).status, 503);
  binding.membership.current = admitted;
  assert.equal((await send(comment)).status, 503);
  env.SONG_ENGAGEMENT_VERY = { ...binding };
  assert.deepEqual(await success(send(comment)), receipt);
  const next = { ...comment, requestId: crypto.randomUUID(), body: "second" };
  await success(send(next));
  current = false;
  assert.equal((await send(next)).status, 503);
  current = true;
  assert.equal((await send(open)).status, 503);
  assert.equal(calls, 3);

  await runtime.dispose();
  runtime = persistence(dir);
  env.DB = await runtime.getD1Database("DB");
  env.MEDIA = await runtime.getR2Bucket("MEDIA") as unknown as R2Bucket;
  const reopened = await read();
  assert.equal(reopened.commentCount, 2);
  assert.equal(reopened.viewer?.access, "unavailable");
  assert.equal((await send(open)).status, 503);
  assert.equal((await send({ ...next, requestId: crypto.randomUUID() })).status, 503);
  assert.equal(await env.DB.prepare("SELECT count(*) AS n FROM song_commands").first("n"), 2);
  assert.equal(calls, 3);
});

// A service-only opt-in. The verifier and the independent store admission are
// simulated here. Neither is installed by ordinary or named login.
for (const enrollment of ["ordinary", "named"]) {
  test(`${enrollment} song enrollment needs one receipt and fresh access for each later command`,
    { timeout: 180_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "song-members-"));
    let runtime = persistence(join(dir, "original"));
    t.after(async () => {
      await runtime.dispose();
      await rm(dir, { recursive: true, force: true });
    });
    const f = await web2FirstSongFixture({ runtime, http: true, memberOrigins: pages, authorizationVersion: 2 });
    t.after(f.close);
    const { fetch: call, env, db, configuration, deployment } = f.application;
    const { communityId } = configuration();
    const poster = await f.login(), other = await f.login("other");
    await f.publish(poster);
    const { posts } = await (await call("/api/feed")).json() as { posts: { manifest: { postId: string } }[] };
    const { postId } = posts[0].manifest;
    const path = "/api/posts/" + postId + "/engagement", namedPath = "/api/named/actions/" + path.slice(5);
    const schema = await readFile("packages/community/song-engagement.sql", "utf8");
    await db.batch(schema.split(";").map(part => part.trim()).filter(Boolean).map(sql => db.prepare(sql)));
    const bearer = token(), end = Date.now() + 300_000;
    await db.prepare(`INSERT INTO community_sessions
      SELECT ?, community_id, ?, account_id, binding_id, ?, ? FROM community_sessions WHERE session_hash=?`)
      .bind(hashText(bearer), "named-member:" + hashJson([deployment.planId, configuration(), pages[0]]),
        "until:" + end + ":" + poster.session.mossAddress, end, hashText(poster.cookie.split("=")[1])).run();
    const headers = { origin: pages[0], authorization: "Bearer " + bearer };
    const ordinary = (account: typeof poster) => ({
      read: () => success(call(path, { headers: { cookie: account.cookie } })),
      send: (data: object) => account.write(path, "POST", JSON.stringify(data), { "content-type": "application/json" }),
    });
    const named = {
      read: () => success(call(namedPath, { headers })),
      send: (data: object) => call(namedPath, { method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(data) }),
    };
    const [first, next] = enrollment === "ordinary" ? [ordinary(poster), named] : [named, ordinary(poster)];
    const authorId = (await first.read()).viewer!.authorId;
    const account = await db.prepare("SELECT account_id FROM community_accounts WHERE author_id=?")
      .bind(authorId).first<string>("account_id");
    assert.ok(account);
    const vote = { communityId, authorId, requestId: crypto.randomUUID(), kind: "vote", vote: "up", version: 0, commentId: null };
    const comment = { communityId, authorId, requestId: crypto.randomUUID(), kind: "comment", parentId: null, body: "second" };
    const count = () => env.DB.prepare("SELECT count(*) AS n FROM song_commands").first<number>("n");
    let opens = 0, polls = 0, current = true;
    const profile = { purpose: "song-engagement", communityId, scope: songEngagementScope(communityId),
      appId: "offline-engagement", enabled: () => true, membership: { database: db, current: () => current } };
    const verifier = () => songVerification(profile, {
      async open() { return { id: "local-" + ++opens, launchUrl: "fixture://return" }; },
      async subject() { polls++; return "123456789"; },
    });
    const prove = async (client: typeof named, data: object) => {
      await success(client.send({ ...data, verification: "open" }));
      assert.deepEqual(await success(client.send({ ...data, verification: "poll" })), { state: "complete" });
    };

    // A legacy binding has no enrollment receipt, even for this same subject.
    if (enrollment === "ordinary") await db.prepare("INSERT INTO song_participants VALUES(?,?,?)")
      .bind(communityId, account, hashJson(["song-engagement", communityId, "123456789"])).run();
    env.SONG_ENGAGEMENT = verifier();
    assert.equal((await first.read()).viewer?.access, "verify");
    assert.equal((await first.send(vote)).status, 403);
    const stale = { ...vote, requestId: crypto.randomUUID(), version: 1 };
    await prove(first, stale);
    assert.equal((await first.read()).viewer?.access, "verified");
    assert.equal((await first.send(stale)).status, 409);
    assert.equal((await first.send(comment)).status, 403);
    await prove(first, vote);
    assert.equal((await next.read()).viewer?.access, "verify");
    assert.equal((await first.send(vote)).status, 403);
    assert.equal((await first.read()).viewer?.access, "verified");
    assert.equal((await next.send(vote)).status, 403);
    assert.equal((await first.send({ ...vote, vote: "down" })).status, 403);
    assert.equal((await first.send({ ...vote, requestId: crypto.randomUUID() })).status, 403);
    assert.equal(await count(), 0);
    const receipt = { requestId: vote.requestId, targetId: postId };
    assert.deepEqual(await success(first.send(vote)), receipt);
    assert.deepEqual(await success(first.send(vote)), receipt);
    assert.equal((await first.read()).score, 1);

    // Discard all pending proof state and use the same admitted store.
    env.SONG_ENGAGEMENT = verifier();
    const second = await success<{ requestId: string; targetId: string }>(next.send(comment));
    assert.equal(second.requestId, comment.requestId);
    assert.deepEqual(await success(first.send(comment)), second);
    assert.equal((await next.read()).viewer?.access, "verified");
    assert.equal((await first.read()).comments[0].id, second.targetId);
    assert.equal((await next.send({ ...vote, requestId: crypto.randomUUID() })).status, 409);
    assert.equal((await next.send({ ...comment, body: "different" })).status, 409);
    assert.deepEqual(await success(next.send({ ...comment, verification: "open" })), { state: "complete" });
    const renewed = ordinary(await f.login());
    const change = { ...vote, requestId: crypto.randomUUID(), vote: "down", version: 1 };
    await success(renewed.send(change));
    assert.equal((await first.read()).score, -1);
    assert.deepEqual([opens, polls, await count()], [2, 2, 3]);

    const late = { ...comment, requestId: crypto.randomUUID() };
    const block = () => db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(blockKey(account)).run();
    const undo = () => db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(account)).run();
    await block();
    assert.equal((await first.read()).viewer?.access, "blocked");
    assert.equal((await next.send(comment)).status, 403);
    const stranger = ordinary(other);
    const transfer = { ...late, authorId: (await stranger.read()).viewer!.authorId };
    await prove(stranger, transfer);
    assert.equal((await stranger.read()).viewer?.access, "blocked");
    assert.equal((await stranger.send(transfer)).status, 403);
    await undo();
    assert.deepEqual(await success(next.send(vote)), receipt);

    // Change authority after authentication and the membership lookup.
    const during = async (mutate: () => Promise<unknown>, data = late) => {
      let published = false, changed = false;
      const response = await communityFetch(new Request(deployment.origin + namedPath, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(data),
      }), env, {
        configuration: async () => configuration(),
        freshConfiguration: async () => { published = true; return configuration(); },
        settledConfiguration: async () => {
          if (published && !changed) { changed = true; await mutate(); }
          return configuration();
        },
        verifyLogin: async () => assert.fail("unexpected login"),
        creatorHealth: async () => assert.fail("unexpected creator service"),
      });
      assert.ok(changed, await response.clone().text());
      return response.status;
    };
    assert.equal(await during(block), 401);
    await undo();
    assert.equal(await during(async () => { current = false; }), 503);
    assert.equal((await first.send(late)).status, 503);
    current = true;
    env.SONG_ENGAGEMENT = verifier();
    assert.equal(await during(() => db.prepare("UPDATE song_memberships SET active=0").run(), comment), 409);
    assert.equal((await first.send(late)).status, 403);
    assert.equal((await next.send(vote)).status, 403);
    await db.prepare("UPDATE song_memberships SET active=1").run();
    const row = await db.prepare("SELECT * FROM song_memberships").first();
    assert.ok(row);
    assert.equal(await during(() => db.prepare("DELETE FROM song_memberships").run()), 409);
    await db.prepare("INSERT INTO song_memberships VALUES(" + Object.keys(row).map(() => "?").join(",") + ")")
      .bind(...Object.values(row)).run();
    assert.equal(await during(() => db.prepare("DELETE FROM community_sessions WHERE session_hash=?")
      .bind(hashText(bearer)).run()), 401);
    assert.equal((await named.send(late)).status, 401);
    const otherIssuer = { ...profile, appId: "different-application" };
    env.SONG_ENGAGEMENT = songVerification(otherIssuer, {
      async open() { return assert.fail("unexpected launch"); },
      async subject() { return assert.fail("unexpected verification"); },
    });
    assert.equal((await ordinary(poster).send(late)).status, 403);
    env.SONG_ENGAGEMENT = verifier();
    assert.equal(await count(), 3);
    assert.deepEqual([opens, polls], [3, 3]);

    await runtime.dispose();
    await cp(join(dir, "original"), join(dir, "copy"), { recursive: true });
    runtime = persistence(join(dir, "copy"));
    env.DB = await runtime.getD1Database("DB");
    env.MEDIA = await runtime.getR2Bucket("MEDIA") as unknown as R2Bucket;
    const copied = ordinary(poster);
    assert.equal((await copied.read()).viewer?.access, "unavailable");
    assert.equal((await copied.send(late)).status, 503);
    assert.equal((await copied.send({ ...late, verification: "open" })).status, 503);
    assert.deepEqual([opens, polls, await count()], [3, 3, 3]);
    t.diagnostic("One admitted account across both routes. The copied store cannot enroll or write.");
  });
}

// Both requests have already seen no membership when the first comment commits.
for (const route of ["ordinary", "named"]) {
  test(`${route} overlapping first comment recovers the committed target after a lost reply`,
    { timeout: 180_000 }, async t => {
    const f = await web2FirstSongFixture({ http: true, memberOrigins: pages, authorizationVersion: 2 });
    t.after(f.close);
    const { fetch: call, env, db, configuration, deployment } = f.application;
    const { communityId } = configuration();
    const poster = await f.login();
    await f.publish(poster);
    const { posts } = await (await call("/api/feed")).json() as { posts: { manifest: { postId: string } }[] };
    const { postId } = posts[0].manifest;
    const path = (route === "named" ? "/api/named/actions" : "/api") + "/posts/" + postId + "/engagement";
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (route === "named") {
      const bearer = token(), end = Date.now() + 300_000;
      await db.prepare(`INSERT INTO community_sessions
        SELECT ?, community_id, ?, account_id, binding_id, ?, ? FROM community_sessions WHERE session_hash=?`)
        .bind(hashText(bearer), "named-member:" + hashJson([deployment.planId, configuration(), pages[0]]),
          "until:" + end + ":" + poster.session.mossAddress, end, hashText(poster.cookie.split("=")[1])).run();
      Object.assign(headers, { origin: pages[0], authorization: "Bearer " + bearer });
    } else Object.assign(headers, { origin: deployment.origin, cookie: poster.cookie, "x-csrf-token": poster.session.csrf });
    const schema = await readFile("packages/community/song-engagement.sql", "utf8");
    await db.batch(schema.split(";").map(part => part.trim()).filter(Boolean).map(sql => db.prepare(sql)));
    let opens = 0, polls = 0;
    env.SONG_ENGAGEMENT = songVerification({
      purpose: "song-engagement", communityId, scope: songEngagementScope(communityId), appId: "offline-engagement",
      enabled: () => true, membership: { database: db, current: () => true },
    }, {
      async open() { opens++; return { id: "local", launchUrl: "fixture://return" }; },
      async subject() { polls++; return "123456789"; },
    });
    const read = () => success(call(path, { headers: route === "named"
      ? { origin: pages[0], authorization: headers.authorization } : { cookie: poster.cookie } }));
    const authorId = (await read()).viewer!.authorId;
    const command = { communityId, authorId, requestId: crypto.randomUUID(), kind: "comment", parentId: null, body: "first" };
    const send = (data: object) => call(path, { method: "POST", headers, body: JSON.stringify(data) });
    await success(send({ ...command, verification: "open" }));
    await success(send({ ...command, verification: "poll" }));
    assert.equal((await read()).viewer?.access, "verified");

    const overlap = async (commit: () => Promise<void>) => {
      let published = false, ran = false;
      const response = await communityFetch(new Request(deployment.origin + path, {
        method: "POST", headers, body: JSON.stringify(command),
      }), env, {
        configuration: async () => configuration(),
        freshConfiguration: async () => { published = true; return configuration(); },
        settledConfiguration: async () => {
          if (published && !ran) { ran = true; await commit(); }
          return configuration();
        },
        verifyLogin: async () => assert.fail("unexpected login"),
        creatorHealth: async () => assert.fail("unexpected creator service"),
      });
      assert.ok(ran, await response.clone().text());
      return response;
    };
    let retry: Response | undefined;
    const revoked = await overlap(async () => {
      retry = await overlap(async () => {
        // Discard the winning reply. Only the retry can supply the target ID.
        assert.equal((await send(command)).status, 200);
      });
      await db.prepare("UPDATE song_memberships SET active=0").run();
    });
    assert.equal(revoked.status, 409);
    assert.ok(retry);
    const thread = await read();
    assert.equal(thread.commentCount, 1);
    assert.deepEqual([opens, polls], [1, 1]);
    assert.deepEqual(await db.prepare(`SELECT (SELECT count(*) FROM song_commands) AS receipts,
      (SELECT count(*) FROM song_participants) AS participants, (SELECT count(*) FROM song_memberships) AS members,
      (SELECT count(*) FROM song_comments) AS comments`).first(), { receipts: 1, participants: 1, members: 1, comments: 1 });
    await db.prepare("UPDATE song_memberships SET active=1").run();
    assert.equal((await send({ ...command, body: "different" })).status, 409);
    assert.deepEqual(await success(Promise.resolve(retry)), { requestId: command.requestId, targetId: thread.comments[0].id });

    const targetId = thread.comments[0].id, requestId = crypto.randomUUID();
    assert.equal((await send({ communityId, authorId, requestId, kind: "delete", commentId: targetId })).status, 200);
    const lookup = () => call(path + `?receipt=${requestId}&kind=delete&commentId=${targetId}` +
      `&communityId=${communityId}&authorId=${authorId}`, { headers: route === "named"
        ? { origin: pages[0], authorization: headers.authorization } : { cookie: poster.cookie } });
    assert.deepEqual(await success(lookup()), { communityId, postId, authorId, requestId, kind: "delete", targetId });
    await db.prepare("UPDATE song_memberships SET active=0").run();
    assert.equal((await lookup()).status, 403);
    assert.deepEqual([opens, polls], [1, 1]);
  });
}
