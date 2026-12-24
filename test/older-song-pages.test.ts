// Every published song can be reached page by page, over the real installed
// routes and a local chain. Ways this can fail:
//  1. The songs behind the newest hundred are missing, or come twice.
//  2. A page has no limit, or the last one still promises more.
//  3. A withdrawn song is on a page.
//  4. The feed does not say that there is more, or says so without reason.
//  5. The bot's list ends at a hundred.
import assert from "node:assert/strict";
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
