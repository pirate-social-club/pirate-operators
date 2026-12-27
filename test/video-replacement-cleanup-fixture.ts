import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { actor, fixture } from "./community-media-fixture.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";

// The posting worker uses the offline chain, a simulated pin store and gateway,
// and the media fixture's persistent database and bucket across service opens.
export async function damagedVideo(t: TestContext) {
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const { configuration, posts, ports } = owner;
  const { communityId, postsContract } = configuration;
  const postId = hashJson("source");
  const f = await fixture(t, {
    communityId,
    songKey: songKeyOf({ communityId, chainId: 6343, posts: postsContract, postId }),
    publication: { postId, manifestSha256: hashJson("manifest") },
  });
  await f.db.prepare("INSERT INTO community_accounts VALUES(?,?,?)")
    .bind(actor.accountId, owner.session.author_id, f.now()).run();
  f.allowPublic();
  const stored = new Map<string, Uint8Array<ArrayBuffer>>();
  let pins = 0;
  f.service.ports.video = {
    currentConfiguration: ports.posting.currentConfiguration,
    posting: () => ports.posting,
    reads: {
      client: posts.client,
      profile: posts.profile,
      transport: async (request) => {
        const bytes = stored.get(new URL(request.url).pathname.slice(6));
        return bytes ? new Response(bytes) : new Response(null, { status: 404 });
      },
    },
    async pin(request) {
      const frame = await request.arrayBuffer();
      const offset = 4 + new DataView(frame).getUint32(0);
      const { message: { action, intent } } = JSON.parse(
        new TextDecoder().decode(frame.slice(4, offset)),
      );
      const cid = intent.uri.slice(7);
      if (action === "held" && stored.has(cid)) return Response.json({ storage: "held" });
      assert.equal(action, "pin");
      pins++;
      stored.set(cid, new Uint8Array(frame, offset));
      return Response.json({ retained: intent });
    },
  };
  const { getBalance } = posts.client;
  posts.client.getBalance = async () => 0n;
  const converted = await f.ready({
    purpose: "public-feed", publicConsent: true, publicationConsent: VIDEO_CONSENT,
  });
  posts.client.getBalance = getBalance;
  assert.equal(converted.state, "publishing");
  const { id, sourceKey, renditionKey } = converted;
  assert.ok(sourceKey && renditionKey);
  f.ports.active = async () => false;
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).error, "media_account_inactive");
  const damaged = f.source.slice();
  damaged[0] = damaged[0]! ^ 1;
  await f.media.put(renditionKey, damaged);
  f.ports.active = async () => true;
  await f.service.retry(id, actor);
  return { ...f, id, sourceKey, old: renditionKey, effects: () => [pins, posts.broadcasts()], posts };
}
