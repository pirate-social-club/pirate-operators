import assert from "node:assert/strict";
import test from "node:test";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const pages = ["https://community.hns1", "https://community.eth", "https://community.eth.gateway.invalid"];

test("a published song has one public thread without private viewer state", { timeout: 180_000 }, async t => {
  const f = await web2FirstSongFixture({ http: true, memberOrigins: pages, authorizationVersion: 2 });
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
});
