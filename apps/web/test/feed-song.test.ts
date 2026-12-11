import assert from "node:assert/strict";
import { test } from "node:test";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import { postsBySongKey, readSongIdentity } from "../src/media/feed-song.ts";

const community = `0x${"b".repeat(64)}` as const;
const posts = `0x${"4a".repeat(20)}` as const;
const postId = `0x${"1".repeat(64)}` as const;
const config = { chainId: 6343, communityId: community, postsContract: posts };
const answer = (body: unknown, status = 200): typeof fetch =>
  async () => new Response(JSON.stringify(body), { status });

test("a video's song key finds its post, and only through the community's own contract", async () => {
  const identity = await readSongIdentity(community, answer(config));
  assert.deepEqual(identity, { chainId: 6343, posts, communityId: community });
  const songs = [{ manifest: { postId } }, { manifest: { postId: "unsealed" } }];
  const key = songKeyOf({ ...identity!, postId });
  assert.deepEqual([...postsBySongKey(identity, songs)], [[key, postId]]);
  assert.equal(postsBySongKey(null, songs).size, 0);
  for (const other of [
    { ...config, chainId: 1 },
    { ...config, postsContract: `0x${"5".repeat(40)}` },
  ]) {
    const elsewhere = await readSongIdentity(community, answer(other));
    assert.equal(postsBySongKey(elsewhere, songs).get(key), undefined);
  }
  // The document may spell its address with a checksum.
  assert.deepEqual(
    await readSongIdentity(
      community,
      answer({ ...config, postsContract: `0x${posts.slice(2).toUpperCase()}` }),
    ),
    identity,
  );
});

test("a community document that is missing, broken or another's names no songs", async () => {
  for (const transport of [
    answer(config, 503),
    answer(null),
    answer({ ...config, communityId: `0x${"c".repeat(64)}` }),
    answer({ ...config, communityId: undefined }),
    answer({ ...config, chainId: "6343" }),
    answer({ ...config, chainId: 0 }),
    answer({ ...config, postsContract: "0x" }),
    (async () => new Response("<html>")) as typeof fetch,
    (async () => {
      throw new TypeError("offline");
    }) as typeof fetch,
  ])
    assert.equal(await readSongIdentity(community, transport), null);
  // Not a community of this kind at all.
  assert.equal(
    await readSongIdentity("demo", answer({ ...config, communityId: "demo" })),
    null,
  );
});
