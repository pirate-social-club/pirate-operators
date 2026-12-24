// Every published song can be reached page by page, over the real installed
// routes and a local chain. Ways this can fail:
//  1. The songs behind the newest hundred are missing, or come twice.
//  2. A page has no limit, or the last one still promises more.
//  3. A withdrawn song is on a page.
//  4. The feed does not say that there is more, or says so without reason.
//  5. The bot's list ends at a hundred.
//  6. An answer that a published .eth page reads changes its shape, or is closed
//     to it. That page cannot be replaced, so what it needs is written out here
//     and not taken from its present source.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { PostManifest } from "../packages/community/post-manifest.ts";
import type { CommunityFeed, CommunitySongPage } from "../packages/community/application-api.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { publicIpfsCache } from "../services/public-ipfs-cache.ts";
import { telegramPublishedCatalog } from "../services/telegram-catalog.ts";
import { postNewer } from "./fixtures/newer-songs.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("songs behind the newest hundred come page by page, each once", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2,
    lyrics: "The first line\nThe second line\nThe third line\nThe fourth line" });
  t.after(f.close);
  const owner = await f.login(), { db, env, deployment, fetch: call } = f.application;
  // The profile tables, which an installation has and this fixture leaves out.
  const profiles = await readFile(new URL("../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url), "utf8");
  await db.batch(profiles.replace(/--[^\n]*/g, "").split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
  const publish = async () => {
    const { submissionId } = await f.publish(owner);
    return (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId).first<{ post_id: string }>())!.post_id;
  };
  const read = async <T>(path: string) => {
    const response = await call(path);
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  };
  const first = await publish(), withdrawn = await publish();
  assert.equal((await read<CommunityFeed>("/api/feed")).older, undefined);
  assert.deepEqual(await read(`/api/public/songs?after=${first}`),
    { schema: "pirate.community-songs/1", communityId: f.application.configuration().communityId, posts: [], next: null });

  const { post } = await read<{ post: PostManifest }>(`/api/public/posts/${first}/proof`);
  await postNewer(f, post, 130, db);
  const controller = await f.login("controller");
  assert.equal((await controller.write(`/api/operator/songs/${withdrawn}/withdraw`, "POST", "{}",
    { "content-type": "application/json" })).status, 200);
  const expected = [...Array.from({ length: 130 }, (_, index) => `Newer song ${129 - index}`), post.title];

  const feed = await read<CommunityFeed>("/api/feed"),
    community = await read<CommunityFeed>("/api/public/community");
  assert.deepEqual([feed.posts.length, feed.older, community.older], [100, feed.posts.at(-1)!.manifest.postId, feed.older]);
  const titles = feed.posts.map((song) => song.manifest.title), sizes: number[] = [];
  for (let after: string | null = feed.older!; after;) {
    const page: CommunitySongPage = await read(`/api/public/songs?after=${after}`);
    sizes.push(page.posts.length);
    titles.push(...page.posts.map((song) => song.manifest.title));
    after = page.next;
  }
  assert.deepEqual(titles, expected);
  assert.deepEqual(sizes, [20, 11]);
  for (const query of ["", "?after=", "?after=1", `?after=${first}&limit=1000`])
    assert.equal((await call(`/api/public/songs${query}`)).status, 400, query);

  // A mark the index does not have: it may be read anew, and this is not the end.
  const unknown = await call(`/api/public/songs?after=0x${"7".repeat(64)}`);
  assert.deepEqual([unknown.status, await unknown.json()], [503, { error: "public_index_catching_up" }]);

  await t.test("what a published .eth page reads is open to it and keeps its shape", async () => {
    const config = f.application.configuration(), { communityId } = config, hex = /^0x[0-9a-f]{64}$/,
      last = titles.length - 1, before = expected[last - 1]!;
    const open = async (path: string, status = 200) => {
      const response = await call(path, { headers: { origin: "https://community.eth.limo" } });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get("access-control-allow-origin"), "*", path);
      assert.equal(response.headers.get("access-control-allow-credentials"), null, path);
      return await response.json() as Record<string, any>;
    };
    const isSong = (song: Record<string, any>, title: string) => {
      assert.match(song.manifest.postId, hex);
      assert.match(song.transactionHash, hex);
      assert.partialDeepStrictEqual(song, {
        manifest: { schema: "pirate.community-post/4", authorId: post.authorId, title, language: post.language, rating: post.rating },
        audioUrl: `/api/public/posts/${song.manifest.postId}/audio`,
        lyricsText: "The first line\nThe second line\nThe third line\nThe fourth line",
      });
    };
    assert.partialDeepStrictEqual(await open("/.well-known/pirate-client.json"), {
      schema: "pirate.community-client-config/1", communityId, canonicalOrigin: config.app.origin,
      apiBase: "/api", protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
    });
    const about = await open("/api/public/community");
    assert.equal(about.communityId, communityId);
    for (const field of ["name", "description", "lang", "dir"]) assert.equal(typeof about[field], "string", field);
    const list = await open("/api/feed");
    assert.partialDeepStrictEqual(list, { schema: "pirate.community-feed/1", communityId });
    assert.equal(list.older, list.posts[99].manifest.postId);
    isSong(list.posts[0], expected[0]!);
    const people = await open(`/api/public/authors?ids=${post.authorId}`);
    assert.partialDeepStrictEqual(people, { schema: "pirate.community-profile-list/1", communityId });
    assert.partialDeepStrictEqual(people.profiles[0], { schema: "pirate.community-profile/1", communityId, authorId: post.authorId });
    assert.ok(Number.isSafeInteger(people.profiles[0].revision));
    for (const field of ["displayName", "bio", "avatarRef", "coverRef"])
      assert.ok(people.profiles[0][field] === null || typeof people.profiles[0][field] === "string", field);
    // A song by its link, and the next page of the list.
    isSong(await open(`/api/public/posts/${first}`), post.title);
    const page = await open(`/api/public/songs?after=${list.older}`);
    assert.partialDeepStrictEqual(page, { schema: "pirate.community-songs/1", communityId });
    assert.equal(page.next, page.posts[19].manifest.postId);
    const end = await open(`/api/public/songs?after=${page.next}`);
    assert.equal(end.next, null);
    isSong(end.posts.at(-1), expected[last]!);
    isSong(end.posts.at(-2), before);
    // Told apart: a song that is not there, and an answer that is late.
    await open(`/api/public/posts/${withdrawn}`, 404);
    await open(`/api/public/songs?after=0x${"7".repeat(64)}`, 503);
  });

  await t.test("the bot's list goes on behind the hundred", async () => {
    const config = f.application.configuration(), unavailable = async () => { throw Error("not in this test"); };
    const catalog = telegramPublishedCatalog({ db: env.DB, config, reads: { profile: publicPostsProfile(deployment), client: f.chain.client,
        transport: communityIpfsTransport(deployment), contentCache: publicIpfsCache(env.MEDIA) },
      origin: config.app.origin, publicOffers: unavailable, nextDrawAt: unavailable,
      songProgress: unavailable, referenceAudio: unavailable });
    const actor = { communityId: config.communityId } as Parameters<typeof catalog.list>[0], blocks: string[][] = [];
    let next: string | null | undefined;
    do {
      const block = await catalog.list(actor, null, next ?? undefined);
      blocks.push(block.songs.map((song) => song.title));
      next = block.next;
    } while (next);
    assert.deepEqual(blocks.map((block) => block.length), [100, 31]);
    assert.deepEqual(blocks.flat(), expected);
  });
});
