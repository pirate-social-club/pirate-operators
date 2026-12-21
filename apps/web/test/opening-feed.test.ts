import assert from "node:assert/strict";
import test from "node:test";
import { openingFeed } from "../src/live/opening-feed.ts";

const communityId = `0x${"c".repeat(64)}`;
const onAir = {
  schema: "pirate.community-live-post/1", postId: `0x${"a".repeat(64)}`, slug: "harbor-set-aaaa",
  title: "Harbor set", state: "live", postUrl: "/posts/harbor-set-aaaa/",
  startedAtMs: 1_797_800_000_000, replayUntilMs: 1_798_059_200_000,
};

test("the first read brings the broadcast that is on", () => {
  const feed = openingFeed(communityId, [], { livePosts: [onAir] });
  assert.deepEqual(feed, { schema: "pirate.community-feed/1", communityId, posts: [], livePosts: [onAir] });
});

test("a community read without Live posts still opens the page", () => {
  for (const livePosts of [undefined, null, "none"])
    assert.deepEqual(openingFeed(communityId, [], { livePosts }), { schema: "pirate.community-feed/1", communityId, posts: [] });
});
