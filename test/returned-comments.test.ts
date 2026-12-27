// A stopped copy can predate an acknowledged removal. Guard against a
// refused remove, a missing post mistaken for redaction, and lost replies.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { publicSongs } from "../services/community-public.ts";
import type { SongVerification } from "../services/song-engagement.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

test("returning an older copy must not republish a removed comment on a readable song", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-comments-"));
  const copy = join(folder, "before.sqlite"), original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config, origin, operator, member, reader, song, control } = await discussionSite(original);
  const { communityId } = config, { postId } = song;
  const path = "/posts/" + postId + "/engagement";
  // Only writes get a session-bound test grant. Every guest reads without a verifier or a cookie.
  const verify: SongVerification = async scope => ({ ...scope, subject: scope.accountId, expiresAt: Date.now() + 60_000 });
  function site(db: DatabaseSync) {
    const DB = sqliteD1(db) as unknown as D1Database;
    const env = { DB, COMMUNITY_NAME: "Discussion" } as CommunityEnv;
    return {
      async intact() {
        const posts = await publicSongs(DB, config, ports.publicReads!);
        assert.deepEqual(posts.map(({ post, transactionHash }) => [post.postId, post.title, transactionHash]), [
          [control.postId, "Other track", control.transactionHash], [postId, "Discussion track", song.transactionHash],
        ]);
      },
      async guest() {
        const response = await communityFetch(new Request(origin + "/api/public" + path), env, ports);
        assert.equal(response.status, 200, await response.clone().text());
        const page = await response.json() as { viewer: unknown; communityId: string; postId: string; commentCount: number;
          comments: { id: string; parentId: string | null; body: string; authorId: string }[]; nextCursor: string | null };
        assert.deepEqual([page.viewer, page.communityId, page.postId, page.nextCursor], [null, communityId, postId, null]);
        assert.equal(page.commentCount, page.comments.length);
        return page;
      },
      async write({ headers, authorId }: typeof member, action: object) {
        const requestId = crypto.randomUUID();
        const response = await communityFetch(new Request(origin + "/api" + path, { method: "POST", headers,
          body: JSON.stringify({ communityId, authorId, requestId, ...action }) }), { ...env, SONG_ENGAGEMENT: verify }, ports);
        assert.equal(response.status, 200, await response.clone().text());
        const receipt = await response.json() as { requestId: string; targetId: string };
        assert.equal(receipt.requestId, requestId);
        assert.match(receipt.targetId, /^[0-9a-f]{64}$/);
        return receipt.targetId;
      },
    };
  }

  const live = site(original), removed = "Remove this line", kept = "Keep this reply";
  const parent = await live.write(member, { kind: "comment", parentId: null, body: removed });
  const reply = await live.write(reader, { kind: "comment", parentId: parent, body: kept });
  await live.intact();
  assert.deepEqual((await live.guest()).comments.map(c => [c.id, c.parentId, c.authorId, c.body]), [
    [parent, null, member.authorId, removed], [reply, parent, reader.authorId, kept],
  ]);
  await backup(original, copy);

  assert.equal(await live.write(operator, { kind: "remove", commentId: parent }), parent);
  await live.intact();
  assert.deepEqual((await live.guest()).comments.map(c => [c.id, c.parentId, c.authorId, c.body]), [
    [reply, null, reader.authorId, kept],
  ]);
  original.close();

  settleCommunity(copy);
  const restored = new DatabaseSync(copy);
  try {
    const returned = site(restored);
    await returned.intact();
    const page = await returned.guest();
    assert.equal(JSON.stringify(page).includes(removed), false, "the old copy exposed the removed text to a guest");
  } finally {
    restored.close();
  }
});
