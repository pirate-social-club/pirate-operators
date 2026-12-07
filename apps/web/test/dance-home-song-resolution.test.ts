import assert from "node:assert/strict";
import test from "node:test";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import {
  fetchCommunitySongIdentity,
  parseCommunitySongIdentity,
  resolveDanceHomeSongPostId,
} from "../src/media/dance-home-song-resolution.ts";

const COMMUNITY_ID =
  "0xbe4bae0b4220e0b424686da9601d798a7e460b39555e22b3e1981323d485c481" as const;
const POSTS_CONTRACT =
  "0x45dba0800412fb78ea5cedf7147e924f14d3c890" as const;
const POST_ID =
  "0x99d539e1562f5911da2f4f7fe6a9366d4dd49263b58168c0a9b26a18c023b17d" as const;
const OTHER_POST_ID =
  "0x1111111111111111111111111111111111111111111111111111111111111111" as const;

const REAL_DERIVED_SONG_KEY = songKeyOf({
  chainId: 6343,
  posts: POSTS_CONTRACT,
  communityId: COMMUNITY_ID,
  postId: POST_ID,
});

const IDENTITY = {
  chainId: 6343,
  postsContract: POSTS_CONTRACT,
  communityId: COMMUNITY_ID,
} as const;

test("real derived songKeyOf resolves back to the canonical public song postId", () => {
  assert.notEqual(
    REAL_DERIVED_SONG_KEY.toLowerCase(),
    POST_ID.toLowerCase(),
    "derived songKey must differ from raw postId",
  );
  const posts = [
    { manifest: { postId: OTHER_POST_ID } },
    { manifest: { postId: POST_ID } },
  ];
  assert.equal(
    resolveDanceHomeSongPostId(REAL_DERIVED_SONG_KEY, posts, IDENTITY),
    POST_ID,
  );
  assert.equal(
    resolveDanceHomeSongPostId(
      `0x${REAL_DERIVED_SONG_KEY.slice(2).toUpperCase()}`,
      posts,
      IDENTITY,
    ),
    POST_ID,
  );
});

test("raw postId does not falsely match a derived media feed songKey", () => {
  const posts = [{ manifest: { postId: POST_ID } }];
  assert.equal(resolveDanceHomeSongPostId(POST_ID, posts, IDENTITY), null);
  assert.equal(resolveDanceHomeSongPostId(REAL_DERIVED_SONG_KEY, posts, null), null);
});

test("cross-community or different postsContract derived keys fail closed", () => {
  const posts = [{ manifest: { postId: POST_ID } }];
  const otherCommunityKey = songKeyOf({
    chainId: 6343,
    posts: POSTS_CONTRACT,
    communityId: OTHER_POST_ID,
    postId: POST_ID,
  });
  const otherChainKey = songKeyOf({
    chainId: 31337,
    posts: POSTS_CONTRACT,
    communityId: COMMUNITY_ID,
    postId: POST_ID,
  });
  assert.equal(resolveDanceHomeSongPostId(otherCommunityKey, posts, IDENTITY), null);
  assert.equal(resolveDanceHomeSongPostId(otherChainKey, posts, IDENTITY), null);
});

test("parseCommunitySongIdentity validates communityId, chainId, and non-zero postsContract", () => {
  assert.deepEqual(
    parseCommunitySongIdentity(
      {
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: `0x${COMMUNITY_ID.slice(2).toUpperCase()}`,
        postsContract: `0x${POSTS_CONTRACT.slice(2).toUpperCase()}`,
      },
      COMMUNITY_ID,
    ),
    IDENTITY,
  );
  assert.equal(
    parseCommunitySongIdentity(
      {
        chainId: 6343,
        communityId: OTHER_POST_ID,
        postsContract: POSTS_CONTRACT,
      },
      COMMUNITY_ID,
    ),
    null,
  );
  assert.equal(
    parseCommunitySongIdentity(
      {
        chainId: 6343,
        communityId: COMMUNITY_ID,
        postsContract: "0x0000000000000000000000000000000000000000",
      },
      COMMUNITY_ID,
    ),
    null,
  );
});

test("fetchCommunitySongIdentity reads /.well-known/pirate-community.json fail-closed", async () => {
  const calls: string[] = [];
  const okIdentity = await fetchCommunitySongIdentity(COMMUNITY_ID, async (input) => {
    calls.push(String(input));
    return Response.json({
      schema: "pirate.community-config/4",
      chainId: 6343,
      communityId: COMMUNITY_ID,
      postsContract: POSTS_CONTRACT,
    });
  });
  assert.deepEqual(calls, ["/.well-known/pirate-community.json"]);
  assert.deepEqual(okIdentity, IDENTITY);

  const rejected = await fetchCommunitySongIdentity(
    COMMUNITY_ID,
    async () => new Response(null, { status: 503 }),
  );
  assert.equal(rejected, null);
});
