// The operator's two actions on a published song, over the installed routes
// and a local chain. Guarded here: anyone else who can sign in changing a
// song, a kept feed that shows the old title or a withdrawn song, and a
// receipt that no longer matches the chain.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { Hex } from "viem";
import { songKeyOf } from "../packages/protocol/records.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

/** The poster names an artist until the song is sent. */
const name = (account: Account, submissionId: string, body: object, headers = {}) =>
  account.write(`/api/uploads/${submissionId}/artist`, "PUT", JSON.stringify(body), {
    "content-type": "application/json", ...headers,
  });

async function published(
  t: import("node:test").TestContext,
  beforeSeal?: (fixture: Fixture, owner: Login, submissionId: string) => Promise<void>,
) {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application,
    owner = await f.login(),
    member = await f.login("other");
  let submissionId = "";
  await f.publish(owner, {
    beforeSeal: async (id) => {
      submissionId = id;
      await beforeSeal?.(f, owner, id);
    },
  });
  const controller = f.application.configuration().controller.toLowerCase(),
    operator =
      owner.session.mossAddress.toLowerCase() === controller
        ? owner
        : await f.login("controller");
  assert.equal(operator.session.mossAddress.toLowerCase(), controller);
  // The first proof of a song writes its row, and a reader's feed proves it.
  assert.equal((await f.application.fetch("/api/feed")).status, 200);
  const row = await db
    .prepare("SELECT post_id FROM public_post_revisions")
    .first<{ post_id: string }>();
  assert.ok(row);
  env.PUBLIC_RESULTS = createPublicResults();
  env.LIVE_WAIT_UNTIL = () => {};
  const get = (path: string, cookie?: string) =>
      f.application.fetch(path, cookie ? { headers: { cookie } } : undefined),
    titles = async () => {
      const response = await get("/api/feed");
      assert.equal(response.status, 200);
      return ((await response.json()) as { posts: { manifest: { title: string } }[] }).posts
        .map((post) => post.manifest.title);
    };
  return { db, config: f.application.configuration(), owner, submissionId, operator, member, get, titles, postId: row.post_id,
    path: `/api/operator/songs/${row.post_id}` };
}
type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
type Login = Awaited<ReturnType<Fixture["login"]>>;
type Account = Awaited<ReturnType<typeof published>>["member"];
const send = (account: Account, path: string, body: object) =>
  account.write(path, "POST", JSON.stringify(body), { "content-type": "application/json" });
const refusal = async (response: Response) =>
  [response.status, ((await response.json()) as { error?: string }).error];

test("only the operator corrects a published title, and the receipt keeps the original", { timeout: 180_000 }, async (t) => {
  const { operator, member, get, titles, path, postId } = await published(t),
    [original] = await titles();
  assert.ok(original);
  const seen = async (cookie: string) =>
    ((await (await get("/api/session", cookie)).json()) as { operator?: true }).operator;
  assert.deepEqual([await seen(operator.cookie), await seen(member.cookie)], [true, undefined]);

  assert.deepEqual(
    await refusal(await send(member, `${path}/title`, { title: "Taken over" })),
    [403, "song_operator_required"],
  );
  assert.deepEqual(await titles(), [original]);

  const changed = await send(operator, `${path}/title`, { title: "  Corrected title " });
  assert.equal(changed.status, 200, await changed.clone().text());
  assert.deepEqual(await titles(), ["Corrected title"]);
  // A link to a song that the feed no longer lists asks for it alone.
  const [listed] = ((await (await get("/api/feed")).json()) as { posts: unknown[] }).posts;
  assert.deepEqual(await (await get(`/api/public/posts/${postId}`)).json(), listed);
  const receipt = (await (await get(`/api/public/posts/${postId}/proof`)).json()) as { post: { title: string } };
  assert.equal(receipt.post.title, original);
  assert.equal((await send(operator, `${path}/title`, { title: "   " })).status, 400);
  assert.deepEqual(await titles(), ["Corrected title"]);
});

test("only the operator withdraws a song, and it leaves the site at once", { timeout: 180_000 }, async (t) => {
  const { db, operator, member, get, titles, path, postId } = await published(t),
    before = await titles(),
    audio = `/api/public/posts/${postId}/audio`;
  assert.equal(before.length, 1);
  assert.equal((await get(audio)).status, 200);

  assert.deepEqual(
    await refusal(await send(member, `${path}/withdraw`, {})),
    [403, "song_operator_required"],
  );
  assert.deepEqual(await titles(), before);

  assert.equal((await send(operator, `${path}/withdraw`, {})).status, 200);
  assert.deepEqual(await titles(), []);
  const unknown = `/api/public/posts/0x${"de".repeat(32)}`;
  for (const gone of [audio, `/api/public/posts/${postId}`, `/api/public/posts/${postId}/proof`, unknown])
    assert.deepEqual(await refusal(await get(gone)), [404, "public_song_not_found"]);
  const stored = () => db.prepare("SELECT value FROM karaoke_state WHERE key LIKE 'publicSong:%'").first("value");
  const first = await stored();
  assert.equal((await send(operator, `${path}/withdraw`, {})).status, 200);
  assert.equal(await stored(), first);
  assert.deepEqual(
    await refusal(await send(operator, `${path}/title`, { title: "Back again" })),
    [404, "public_song_not_found"],
  );
  assert.deepEqual(await titles(), []);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM public_post_revisions").first("n")), 1);
});

// Ways an artist can go wrong: someone else names one, it changes after the
// song is sent, the feed leaves it out or keeps an old one, a title edit drops
// it, or it reaches the signed post.
test("an artist named at posting is shown beside the signed post, and only the operator changes it later", { timeout: 180_000 }, async (t) => {
  const { owner, submissionId, operator, member, get, path, postId } = await published(t, async (f, poster, id) => {
    const other = await f.login("other");
    assert.deepEqual(await refusal(await name(other, id, { artist: "Taken over" })), [404, "submission_not_found"]);
    assert.equal((await name(poster, id, { artist: "x" }, { "x-csrf-token": "wrong" })).status, 403);
    for (const body of [{}, { artist: 1 }, { artist: "x".repeat(201) }, { artist: "x", title: "y" }])
      assert.equal((await name(poster, id, body)).status, 400, JSON.stringify(body));
    for (const artist of ["First", "", "  The Tidewater "]) {
      const saved = await name(poster, id, { artist });
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.deepEqual(await saved.json(), { artist: artist.trim() });
    }
  });
  type Shown = { artist?: string; manifest: { title: string } };
  const shown = async () => {
      const [post] = ((await (await get("/api/feed")).json()) as { posts: Shown[] }).posts;
      assert.ok(post);
      // The link to this one song says the same.
      assert.deepEqual(await (await get(`/api/public/posts/${postId}`)).json(), post);
      return [post.manifest.title, post.artist];
    },
    [title, artist] = await shown();
  assert.equal(artist, "The Tidewater");
  assert.deepEqual(await refusal(await name(owner, submissionId, { artist: "Too late" })), [409, "artist_already_final"]);
  assert.equal((await (await get(`/api/public/posts/${postId}/proof`)).text()).includes("The Tidewater"), false);

  assert.deepEqual(
    await refusal(await send(member, `${path}/title`, { title, artist: "Taken over" })),
    [403, "song_operator_required"],
  );
  assert.equal((await send(operator, `${path}/title`, { title: "Corrected title" })).status, 200);
  assert.deepEqual(await shown(), ["Corrected title", "The Tidewater"]);
  assert.equal((await send(operator, `${path}/title`, { title: "Corrected title", artist: " Low Tide " })).status, 200);
  assert.deepEqual(await shown(), ["Corrected title", "Low Tide"]);
  assert.equal((await send(operator, `${path}/title`, { title: "Corrected title", artist: "" })).status, 200);
  assert.deepEqual(await shown(), ["Corrected title", undefined]);
});

test("only the operator reads how many active member videos a song withdrawal hides", { timeout: 180_000 }, async (t) => {
  const { db, config, owner, operator, member, get, postId, path } = await published(t);
  assert.deepEqual(await refusal(await get(`${path}/withdraw`)), [401, "session_required"]);
  assert.deepEqual(await refusal(await get(`${path}/withdraw`, member.cookie)), [403, "song_operator_required"]);
  assert.deepEqual(await refusal(await get(`${path}/title`, operator.cookie)), [404, "not_found"]);
  assert.deepEqual(
    await refusal(await get(`/api/operator/songs/0x${"de".repeat(32)}/withdraw`, operator.cookie)),
    [404, "public_song_not_found"],
  );

  const count = async () => {
    const response = await get(`${path}/withdraw`, operator.cookie);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()) as { videos: number };
  };
  assert.deepEqual(await count(), { videos: 0 });
  const mediaSql = await readFile(
    new URL("../apps/community-wizard/infra/migrations/0015_community_media.sql", import.meta.url),
    "utf8",
  );
  await db.batch(
    mediaSql.replace(/--[^\n]*/g, "").split(/;\s*(?=(?:CREATE|INSERT|DROP|ALTER|PRAGMA)\s|$)/)
      .map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)),
  );
  assert.deepEqual(await count(), { videos: 0 });

  const accountOf = (wallet: string) =>
    db.prepare(
      `SELECT a.account_id, a.author_id FROM community_accounts a
       JOIN credential_bindings b ON b.account_id=a.account_id WHERE lower(b.subject)=?`,
    ).bind(wallet.toLowerCase()).first<{ account_id: string; author_id: string }>();
  const ownerAccount = await accountOf(owner.session.mossAddress);
  const memberAccount = await accountOf(member.session.mossAddress);
  assert.ok(ownerAccount && memberAccount);

  const key = songKeyOf({
    chainId: config.chainId,
    posts: config.postsContract,
    communityId: config.communityId,
    postId: postId as Hex,
  });
  const otherPost = `0x${"aa".repeat(32)}` as Hex;
  const otherKey = songKeyOf({
    chainId: config.chainId,
    posts: config.postsContract,
    communityId: config.communityId,
    postId: otherPost,
  });
  const future = Date.now() + 86_400_000;
  const insert = (id: string, accountId: string, state: string, purpose: string, expiresAt: number, body: object) =>
    db.prepare(
      `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
       VALUES(?,?,?,?,1,?,?,?,1,?)`,
    ).bind(id, config.communityId, accountId, id, state, purpose, expiresAt, JSON.stringify(body)).run();

  await insert("v-public-song", ownerAccount.account_id, "ready", "public-feed", future, {
    songKey: key, publicSong: { postId },
  });
  await insert("v-song-key-only", memberAccount.account_id, "ready", "public-feed", future, {
    songKey: key,
  });
  await insert("v-withdrawn", ownerAccount.account_id, "withdrawn", "public-feed", future, {
    songKey: key, publicSong: { postId },
  });
  await insert("v-failed", ownerAccount.account_id, "failed", "public-feed", future, {
    songKey: key, publicSong: { postId },
  });
  await insert("v-expired", ownerAccount.account_id, "ready", "public-feed", 1, {
    songKey: key, publicSong: { postId },
  });
  await insert("v-private", ownerAccount.account_id, "ready", "private-review", future, {
    songKey: key,
  });
  await insert("v-other-song", ownerAccount.account_id, "ready", "public-feed", future, {
    songKey: otherKey, publicSong: { postId: otherPost },
  });

  assert.deepEqual(await count(), { videos: 2 });
  assert.equal((await send(operator, `/api/profile/operator/block/${memberAccount.author_id}`, { blocked: true })).status, 200);
  assert.deepEqual(await count(), { videos: 1 });
  assert.equal((await send(operator, `/api/profile/operator/block/${memberAccount.author_id}`, { blocked: false })).status, 200);
  assert.deepEqual(await count(), { videos: 2 });
  assert.equal((await send(operator, `${path}/title`, { title: "Still shown" })).status, 200);
  assert.deepEqual(await count(), { videos: 2 });
  assert.equal((await send(operator, `${path}/withdraw`, {})).status, 200);
  assert.deepEqual(await count(), { videos: 0 });
});
