// The same named site moves between two simulated addresses. A stale binding
// could keep reading the first store, accept old sign-ins or lose the author,
// the song and its media when the second publication starts.
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Miniflare } from "miniflare";
import { parseSiweMessage } from "viem/siwe";
import type { CommunityFeed, CommunitySessionView } from "../packages/community/application-api.ts";
import { clipSong } from "./fixtures/published-clips.ts";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other, web2Owner } from "./fixtures/web2-first-song-chain.ts";

const origin = "https://site.hnstest";
const headers = { origin, "content-type": "application/json" };

function openSite(root: string) {
  return new Miniflare({
    modules: true,
    script: "export default {fetch(){throw Error('unused')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    d1Persist: join(root, "db"),
    r2Buckets: ["MEDIA"],
    r2Persist: join(root, "media"),
  });
}

test("same named Web2 site keeps the author and both songs across a settled copy", { timeout: 240_000 }, async t => {
  // Documentation addresses select local persistence directories only. No DNS,
  // TLS or external network. The same isolated chain and pin store stay up.
  const source = "192.0.2.1", target = "192.0.2.2";
  const root = await mkdtemp(join(tmpdir(), "same-name-"));
  const routes = new Map([[origin, source]]);
  const open = () => openSite(join(root, routes.get(origin)!));
  let runtime = open();
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    await close?.();
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({
    origin, runtime, http: true, authorizationVersion: 2, matchAudio: true, evidenceDirectory: join(root, "trace"),
  });
  close = f.close;
  const app = f.application, communityId = f.chain.profile.communityId;

  async function login(role: "owner" | "other") {
    const user = await f.login(role);
    const address = role === "owner" ? web2Owner.address : web2Other.address;
    const message = parseSiweMessage(user.challenge.message);
    assert.ok(!user.challenge.kind && message.domain === new URL(origin).host && message.uri === origin);
    assert.ok(message.chainId === 6343 && message.address === address && !message.resources?.length);
    const result = await app.fetch("/api/session", { headers: { cookie: user.cookie } });
    assert.equal(result.status, 200);
    const view = await result.json() as CommunitySessionView;
    assert.ok(view.authenticated && view.authorId && view.communityId === communityId);
    assert.ok(view.mossAddress === address.toLowerCase() && view.csrf && view.csrf === user.session.csrf);
    assert.ok(!view.operator && !view.liveHost && view.publisher === (role === "owner"));
    return { ...user, author: view.authorId };
  }
  async function refused(response: Response, code: string) {
    assert.equal(response.status, 401);
    assert.ok((await response.json() as { error: string }).error === code);
  }
  async function signedOut(cookie: string) {
    await refused(await app.fetch("/api/session", { headers: { cookie } }), "session_required");
  }
  async function logout(user: Awaited<ReturnType<typeof login>>) {
    const result = await user.write("/api/logout", "POST", "{}", { "content-type": "application/json" });
    assert.equal(result.status, 200);
    assert.ok(result.headers.get("set-cookie")?.includes("Max-Age=0"));
    await signedOut(user.cookie);
  }

  async function checkSite() {
    const config = await app.liveConfiguration();
    assert.equal(config.communityId, communityId);
    assert.equal(config.app.origin, origin);
    assert.equal(config.feed.endpoint, origin + "/api/feed");
  }

  await checkSite();
  const member = await login("other");
  assert.equal((await f.reserve(member)).status, 403);
  await logout(member);
  const owner = await login("owner"), author = owner.author;
  const first = await f.publish(owner);
  const original = (await f.assertPublicSong(first)).post;
  await logout(owner);
  const active = await login("owner");
  assert.ok(active.author === author && active.cookie !== owner.cookie && active.session.csrf !== owner.session.csrf);

  const issued = await app.fetch("/api/auth/challenge", {
    method: "POST", headers, body: JSON.stringify({ address: web2Owner.address }),
  });
  assert.equal(issued.status, 200);
  const challenge = await issued.json() as { id: string; message: string };
  const proof = { id: challenge.id, signature: await web2Owner.signMessage({ message: challenge.message }) };

  const old = app.db;
  const account = async (db: typeof old) => db.prepare(
    "SELECT COUNT(*) AS n FROM community_accounts WHERE author_id=?",
  ).bind(author).first<number>("n");
  const job = async (db: typeof old) => db.prepare(
    "SELECT phase FROM publication_jobs WHERE job_id=?",
  ).bind(first.jobId).first<string>("phase");
  assert.equal(await account(old), 1);
  assert.equal(await job(old), "published");
  await runtime.dispose();
  await assert.rejects(() => account(old));
  await assert.rejects(() => job(old));

  await cp(join(root, source), join(root, target), { recursive: true });
  const directory = join(root, target, "db");
  const files = (await readdir(directory, { recursive: true })).filter(name => {
    if (!name.endsWith(".sqlite")) return false;
    const db = new DatabaseSync(join(directory, name), { readOnly: true });
    try {
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='community_sessions'").get();
    } finally {
      db.close();
    }
  });
  assert.equal(files.length, 1);
  const file = join(directory, files[0]!);
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(copy.prepare("SELECT count(*) AS n FROM community_sessions").get()?.n, 1);
    const pending = copy.prepare("SELECT consumed, expires_at FROM login_challenges WHERE challenge_id=?").get(proof.id);
    assert.ok(pending?.consumed === 0 && Number(pending.expires_at) > Date.now());
  } finally {
    copy.close();
  }
  settleCommunity(file);

  routes.set(app.deployment.origin, target);
  runtime = open();
  await app.rebind(runtime);
  assert.equal(await account(app.db), 1);
  assert.equal(await job(app.db), "published");

  await checkSite();
  await signedOut(active.cookie);
  assert.ok(parseSiweMessage(challenge.message).expirationTime!.getTime() > Date.now());
  await refused(await app.fetch("/api/auth/verify", {
    method: "POST", headers, body: JSON.stringify(proof),
  }), "expired_or_replayed_challenge");

  const restored = (await f.assertPublicSong(first)).post;
  assert.equal(restored.manifest.postId, original.manifest.postId);
  assert.equal(restored.transactionHash, original.transactionHash);
  const back = await login("owner");
  assert.ok(back.author === author && back.cookie !== active.cookie && back.session.csrf !== active.session.csrf);
  assert.ok(!Buffer.from(first.audio).equals(clipSong.audio));
  const second = await f.publish(back, { song: clipSong });
  assert.equal(second.job.phase, "published");
  assert.equal(f.effects.catalogUploads, 2);

  // This reader sends no cookie, even while the author is signed in.
  await refused(await app.fetch("/api/session"), "session_required");
  const response = await app.fetch("/api/feed");
  assert.equal(response.status, 200);
  const feed = await response.json() as CommunityFeed;
  assert.equal(feed.communityId, communityId);
  assert.equal(feed.posts.length, 2);
  const latest = feed.posts.find(post => post.manifest.postId !== original.manifest.postId);
  assert.ok(latest && latest.transactionHash !== original.transactionHash);
  assert.equal(latest.manifest.title, clipSong.title);
  assert.ok(feed.posts.some(post => post.manifest.postId === original.manifest.postId &&
    post.transactionHash === original.transactionHash));
  for (const post of feed.posts) {
    assert.ok(post.manifest.authorId === author);
    const media = await app.fetch(post.audioUrl);
    assert.equal(media.status, 200);
    assert.deepEqual(new Uint8Array(await media.arrayBuffer()), post === latest ? clipSong.audio : first.audio);
    assert.equal((await app.fetch(`/api/public/posts/${post.manifest.postId}/proof`)).status, 200);
  }
  await logout(back);
  const returningMember = await login("other");
  assert.ok(returningMember.author === member.author);
  assert.equal((await f.reserve(returningMember)).status, 403);
  await logout(returningMember);
});

test("a copy from before song reservation can index the receipt but cannot certify the catalogue", { timeout: 240_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "earlier-song-"));
  const earlier = join(root, "earlier"), active = join(root, "active");
  let runtime = openSite(earlier);
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    await close?.();
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({
    origin, runtime, http: true, authorizationVersion: 2, matchAudio: true, evidenceDirectory: join(root, "trace"),
  });
  close = f.close;
  const app = f.application, owner = await f.login();
  const read = (path: string) => app.fetch(path, { headers: { cookie: owner.cookie } });
  await runtime.dispose();
  await cp(earlier, active, { recursive: true });
  runtime = openSite(active);
  await app.rebind(runtime);
  const song = await f.publish(owner);
  const { post, receipt } = await f.assertPublicSong(song);
  const effects = { ...f.effects };
  await runtime.dispose();
  runtime = openSite(earlier);
  await app.rebind(runtime);

  // A lost seal response leaves only the upload ID. A delivered response
  // also leaves the job ID. Neither lookup can authorize another post.
  assert.deepEqual(await (await read("/api/uploads")).json(), { uploads: [] });
  for (const [path, error] of [
    ["/api/uploads/" + song.submissionId, "submission_not_found"],
    ["/api/jobs/" + encodeURIComponent(song.jobId), "publication_job_not_found"],
  ] as const) {
    const result = await read(path);
    assert.equal(result.status, 404);
    assert.equal((await result.json() as { error: string }).error, error);
  }
  const postId = post.manifest.postId;
  const feed = await app.fetch("/api/feed");
  assert.equal(feed.status, 200);
  assert.deepEqual((await feed.json() as CommunityFeed).posts, []);
  const proof = await app.fetch("/api/public/posts/" + postId + "/proof");
  assert.equal(proof.status, 503);
  assert.equal((await proof.json() as { error: string }).error, "catalog_pending");
  const indexed = await app.db.prepare(
    "SELECT transaction_hash,author_id FROM public_post_revisions WHERE community_id=? AND post_id=?",
  ).bind(f.chain.profile.communityId, postId).all();
  const session = await (await read("/api/session")).json() as CommunitySessionView;
  assert.ok(session.authenticated);
  assert.deepEqual(indexed.results, [{ transaction_hash: receipt.transactionHash, author_id: session.authorId }]);
  assert.deepEqual(f.effects, effects);
});
