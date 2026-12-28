// A stopped copy can predate an operator or member removal of a profile picture.
// Withhold copied avatars and covers reversibly on supported return without
// deleting stored bytes, suppressing ordinary restarts or affecting song covers.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashText } from "../packages/community/common.ts";
import { LIVE_BROADCAST_VERSION } from "../packages/community/live.ts";
import type { LiveChatMessage, LiveChatUpdate } from "../packages/community/live-chat.ts";
import type {
  OwnerProfile,
  ProfileMutationReceipt,
  PublicProfile,
} from "../packages/community-profile/contracts.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { publicSongs } from "../services/community-public.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";

type StoredObject = { bytes: Uint8Array; customMetadata?: Record<string, string> };

function memoryMedia(seed?: Map<string, StoredObject>) {
  const objects = new Map<string, StoredObject>();
  if (seed) {
    for (const [key, entry] of seed) {
      objects.set(key, {
        bytes: entry.bytes.slice(),
        customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
      });
    }
  }
  const bucket = {
    async put(
      key: string,
      value: ArrayBuffer | ArrayBufferView,
      options?: { customMetadata?: Record<string, string> },
    ) {
      const bytes = ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
        : new Uint8Array(value).slice();
      objects.set(key, {
        bytes,
        customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
      });
      return { key, size: bytes.byteLength };
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        customMetadata: entry.customMetadata,
        async arrayBuffer() {
          return entry.bytes.slice().buffer;
        },
      };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  } as unknown as R2Bucket;
  return { bucket, objects };
}

const pixel = (r: number, g: number, b: number) => ({
  publicConsent: true as const,
  width: 1,
  height: 1,
  rgbaBase64: Buffer.from([r, g, b, 255]).toString("base64"),
});

test("supported return withholds copied avatar and cover until revalidated or freshly uploaded", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-profile-media-"));
  const copy = join(folder, "before.sqlite"), normal = join(folder, "normal.sqlite");
  const original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config, origin, operator, member, reader, song, control } = await discussionSite(original);
  const { communityId } = config;

  function site(db: DatabaseSync, media: R2Bucket) {
    const DB = sqliteD1(db) as unknown as D1Database;
    const env = { DB, MEDIA: media, COMMUNITY_NAME: "Discussion" } as CommunityEnv;
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(origin + path, init), env, ports);
    return {
      call,
      async intact() {
        const posts = await publicSongs(DB, config, ports.publicReads!);
        assert.deepEqual(posts.map(({ post, transactionHash }) => [post.postId, post.title, transactionHash]), [
          [control.postId, "Other track", control.transactionHash],
          [song.postId, "Discussion track", song.transactionHash],
        ]);
      },
      async save(account: typeof member, body: object) {
        return call("/api/profile/owner", {
          method: "PUT",
          headers: account.headers,
          body: JSON.stringify(body),
        });
      },
    };
  }

  const liveMedia = memoryMedia();
  const live = site(original, liveMedia.bucket);
  const memberMutation = crypto.randomUUID();
  const memberSaved = await live.save(member, {
    mutationId: memberMutation,
    expectedRevision: 0,
    displayName: "Member One",
    bio: "Initial bio",
    avatarRef: null,
    coverRef: null,
    uploads: { avatar: pixel(10, 20, 30), cover: pixel(40, 50, 60) },
  });
  assert.equal(memberSaved.status, 200, await memberSaved.clone().text());
  const memberReceipt = await memberSaved.json() as ProfileMutationReceipt;
  const oldAvatar = memberReceipt.profile.avatarRef!;
  const oldCover = memberReceipt.profile.coverRef!;
  assert.ok(oldAvatar && oldCover);

  const readerSaved = await live.save(reader, {
    mutationId: crypto.randomUUID(),
    expectedRevision: 0,
    displayName: "Reader One",
    bio: "Kept bio",
    avatarRef: null,
    coverRef: null,
    uploads: { avatar: pixel(70, 80, 90), cover: pixel(100, 110, 120) },
  });
  assert.equal(readerSaved.status, 200, await readerSaved.clone().text());
  const readerReceipt = await readerSaved.json() as ProfileMutationReceipt;
  const readerAvatar = readerReceipt.profile.avatarRef!;
  const readerCover = readerReceipt.profile.coverRef!;
  assert.ok(readerAvatar && readerCover);

  // Copy before post-snapshot removals, including stored media bytes.
  const copiedMedia = memoryMedia(liveMedia.objects);
  const copiedProfileRows = original.prepare("SELECT * FROM community_profiles ORDER BY account_id").all();
  await backup(original, copy);

  // Operator removes member avatar and member removes cover after the copy.
  const opRemove = await live.call("/api/profile/operator/remove-media", {
    method: "POST",
    headers: operator.headers,
    body: JSON.stringify({ mediaRef: oldAvatar, expectedRevision: 1 }),
  });
  assert.equal(opRemove.status, 200, await opRemove.clone().text());
  const coverRemove = await live.save(member, {
    mutationId: crypto.randomUUID(),
    expectedRevision: 2,
    displayName: "Member One",
    bio: "Initial bio",
    avatarRef: null,
    coverRef: null,
  });
  assert.equal(coverRemove.status, 200, await coverRemove.clone().text());
  assert.equal((await live.call(oldAvatar)).status, 404);
  assert.equal((await live.call(oldCover)).status, 404);
  await backup(original, normal);
  original.close();

  // Ordinary restart must not suppress surviving profile pictures.
  const restarted = new DatabaseSync(normal);
  try {
    const up = site(restarted, liveMedia.bucket);
    const readerPublic = await (await up.call(`/api/public/authors/${reader.authorId}`)).json() as PublicProfile;
    assert.equal(readerPublic.avatarRef, readerAvatar);
    assert.equal(readerPublic.coverRef, readerCover);
    assert.equal((await up.call(readerAvatar)).status, 200);
    assert.equal((await up.call(readerCover)).status, 200);
  } finally {
    restarted.close();
  }

  for (const phase of ["return", "restart", "repeat return"]) {
    if (phase !== "restart") settleCommunity(copy);
    const restored = new DatabaseSync(copy);
    try {
      const returned = site(restored, copiedMedia.bucket);
      await returned.intact();
      // Stored rows and media bytes remain intact (reversible withholding).
      assert.deepEqual(restored.prepare("SELECT * FROM community_profiles ORDER BY account_id").all(), copiedProfileRows, phase);
      assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldAvatar}`), phase);
      assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldCover}`), phase);

      // All public profile projections and old direct links withhold both images.
      const list = await (await returned.call(`/api/public/authors?ids=${member.authorId},${reader.authorId}`))
        .json() as { profiles: PublicProfile[] };
      for (const profile of list.profiles) {
        assert.equal(profile.avatarRef, null, phase);
        assert.equal(profile.coverRef, null, phase);
      }
      const single = await (await returned.call(`/api/public/authors/${member.authorId}`)).json() as PublicProfile;
      assert.equal(single.displayName, "Member One");
      assert.equal(single.bio, "Initial bio");
      assert.equal(single.avatarRef, null);
      assert.equal(single.coverRef, null);
      const activity = await (await returned.call(`/api/public/authors/${member.authorId}/activity`))
        .json() as { profile: PublicProfile };
      assert.equal(activity.profile.avatarRef, null);
      assert.equal(activity.profile.coverRef, null);

      for (const ref of [oldAvatar, oldCover, readerAvatar, readerCover]) {
        const direct = await returned.call(ref);
        assert.equal(direct.status, 404, `${phase}: ${ref}`);
        assert.deepEqual(await direct.json(), { error: "profile_media_not_found" });
      }
    } finally {
      restored.close();
    }
  }

  // Releasing unrelated return holds must not clear profile picture holds.
  const reopened = new DatabaseSync(copy);
  try {
    reopened.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .run(`communityReturn:${"a".repeat(64)}:broadcasts`, JSON.stringify({ releasedAt: Date.now() }));
    const returned = site(reopened, copiedMedia.bucket);
    assert.equal((await returned.call(oldAvatar)).status, 404);
    assert.equal((await returned.call(oldCover)).status, 404);

    // Fresh member session sees withheld refs and cannot re-attach old held refs.
    const token = hashText("fresh-member").slice(2);
    reopened.prepare("INSERT INTO community_sessions VALUES(?,?,?,'member','member',?,?)")
      .run(hashText(token), communityId, origin, member.headers["x-csrf-token"], Date.now() + 300_000);
    const freshMember = { ...member, headers: { ...member.headers, cookie: "__Host-community_session=" + token } };

    const ownerView = await (await returned.call("/api/profile/owner", { headers: freshMember.headers }))
      .json() as OwnerProfile;
    assert.equal(ownerView.profile.avatarRef, null);
    assert.equal(ownerView.profile.coverRef, null);

    const oldReceipt = await (await returned.call(`/api/profile/owner/mutations/${memberMutation}`, {
      headers: freshMember.headers,
    })).json() as { receipt: ProfileMutationReceipt };
    assert.equal(oldReceipt.receipt.profile.avatarRef, null);
    assert.equal(oldReceipt.receipt.profile.coverRef, null);

    const reattach = await returned.save(freshMember, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 1,
      displayName: "Member One",
      bio: "Initial bio",
      avatarRef: oldAvatar,
      coverRef: null,
    });
    assert.equal(reattach.status, 409);
    assert.deepEqual(await reattach.json(), { error: "profile_media_unavailable" });

    // A bio-only edit succeeds without republishing or deleting held bytes.
    const bioEdit = await returned.save(freshMember, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 1,
      displayName: "Member One",
      bio: "Updated bio",
      avatarRef: null,
      coverRef: null,
    });
    assert.equal(bioEdit.status, 200, await bioEdit.clone().text());
    assert.equal((await returned.call(oldAvatar)).status, 404);
    assert.equal((await returned.call(oldCover)).status, 404);
    assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldAvatar}`));
    assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldCover}`));

    // Fresh consented upload publishes only the new avatar; old links stay 404 and bytes stay intact.
    const freshUpload = await returned.save(freshMember, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 2,
      displayName: "Member One",
      bio: "Updated bio",
      avatarRef: null,
      coverRef: null,
      uploads: { avatar: pixel(10, 20, 30) },
    });
    assert.equal(freshUpload.status, 200, await freshUpload.clone().text());
    const freshAvatar = (await freshUpload.json() as ProfileMutationReceipt).profile.avatarRef!;
    assert.ok(freshAvatar && freshAvatar !== oldAvatar);
    const updatedPublic = await (await returned.call(`/api/public/authors/${member.authorId}`)).json() as PublicProfile;
    assert.equal(updatedPublic.avatarRef, freshAvatar);
    assert.equal(updatedPublic.coverRef, null);
    assert.equal((await returned.call(freshAvatar)).status, 200);
    assert.equal((await returned.call(oldAvatar)).status, 404);
    assert.equal((await returned.call(oldCover)).status, 404);
    assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldAvatar}`));
    assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldCover}`));

    // Reversibility: clearing one hold key restores only that untouched image.
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?")
      .run(`communityReturn:profileMedia:${communityId}:${readerAvatar}`);
    const readerAfter = await (await returned.call(`/api/public/authors/${reader.authorId}`)).json() as PublicProfile;
    assert.equal(readerAfter.avatarRef, readerAvatar);
    assert.equal(readerAfter.coverRef, null);
    assert.equal((await returned.call(readerAvatar)).status, 200);
    assert.equal((await returned.call(readerCover)).status, 404);
  } finally {
    reopened.close();
  }
});

test("supported return withholds held avatars in live chat after broadcast release while eligible chat works", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-profile-live-chat-"));
  const copy = join(folder, "before.sqlite");
  const original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { ports, config, origin, operator, member, reader } = await discussionSite(original);
  const { communityId } = config;
  original.exec(await readFile(new URL("../apps/community-wizard/infra/migrations/0029_live.sql", import.meta.url), "utf8"));

  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;

  function site(db: DatabaseSync, media: R2Bucket) {
    const DB = sqliteD1(db) as unknown as D1Database;
    const env = {
      DB,
      MEDIA: media,
      COMMUNITY_NAME: "Discussion",
      LIVE_HOST_WALLET: config.controller,
    } as CommunityEnv;
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(origin + path, init), env, { ...ports, now });
    return {
      call,
      save(account: typeof member, body: object) {
        return call("/api/profile/owner", {
          method: "PUT",
          headers: account.headers,
          body: JSON.stringify(body),
        });
      },
      chat(postId: string, account: typeof member, text: string) {
        return call(`/api/live-chat/${postId}`, {
          method: "POST",
          headers: account.headers,
          body: JSON.stringify({ requestId: crypto.randomUUID(), text }),
        });
      },
    };
  }

  function openLive(db: DatabaseSync, label: string, at: number) {
    const id = crypto.randomUUID(), setupId = crypto.randomUUID();
    const postId = hashText("live-" + label), slug = `live-${label}-${postId.slice(2)}`;
    const broadcast = {
      schema: LIVE_BROADCAST_VERSION,
      id,
      setupId,
      communityId,
      accountId: "operator",
      postId,
      slug,
      postPath: `/posts/${slug}/`,
      title: `Live ${label}`,
      state: "live" as const,
      startedAtMs: at,
      replayUntilMs: at + 3_600_000,
      playlistPath: "live.m3u8" as const,
      createdAtMs: at,
      updatedAtMs: at,
      hostCapture: { id: "capture-" + label, lastAtMs: at },
    };
    db.prepare(
      `INSERT INTO live_broadcasts(
         community_id, broadcast_id, setup_id, account_id, author_id, post_id, slug,
         admission_state, broadcast_json, revision, admitted_at_ms, created_at_ms, updated_at_ms
       ) VALUES(?,?,?,?,?,?,?,'live',?,1,?,?,?)`,
    ).run(communityId, id, setupId, "operator", operator.authorId, postId, slug, JSON.stringify(broadcast), at, at, at);
    return postId;
  }

  function freshSession(db: DatabaseSync, role: "member" | "reader", account: typeof member) {
    const token = hashText("fresh-chat-" + role).slice(2);
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .run(hashText(token), communityId, origin, role, role, account.headers["x-csrf-token"], Date.now() + 300_000);
    return { ...account, headers: { ...account.headers, cookie: "__Host-community_session=" + token } };
  }

  const liveMedia = memoryMedia();
  const live = site(original, liveMedia.bucket);

  const memberSaved = await live.save(member, {
    mutationId: crypto.randomUUID(),
    expectedRevision: 0,
    displayName: "Member One",
    bio: "Initial bio",
    avatarRef: null,
    coverRef: null,
    uploads: { avatar: pixel(10, 20, 30) },
  });
  assert.equal(memberSaved.status, 200, await memberSaved.clone().text());
  const oldAvatar = (await memberSaved.json() as ProfileMutationReceipt).profile.avatarRef!;
  assert.ok(oldAvatar);

  const readerSaved = await live.save(reader, {
    mutationId: crypto.randomUUID(),
    expectedRevision: 0,
    displayName: "Reader One",
    bio: "Kept bio",
    avatarRef: null,
    coverRef: null,
    uploads: { avatar: pixel(70, 80, 90) },
  });
  assert.equal(readerSaved.status, 200, await readerSaved.clone().text());
  const readerAvatar = (await readerSaved.json() as ProfileMutationReceipt).profile.avatarRef!;
  assert.ok(readerAvatar);

  // Positive pre-hold control: live chat includes active public avatar refs before return.
  const beforePost = openLive(original, "before", now());
  const beforeMemberChat = await live.chat(beforePost, member, "Before return");
  assert.equal(beforeMemberChat.status, 200, await beforeMemberChat.clone().text());
  const beforeMemberBody = await beforeMemberChat.json() as { message: LiveChatMessage; chat: LiveChatUpdate };
  assert.equal(beforeMemberBody.message.authorId, member.authorId);
  assert.equal(beforeMemberBody.message.isHost, false);
  assert.equal(beforeMemberBody.message.name, "Member One");
  assert.equal(beforeMemberBody.message.text, "Before return");
  assert.equal(beforeMemberBody.message.avatar, oldAvatar);
  assert.equal(beforeMemberBody.chat.messages.length, 1);
  assert.equal(beforeMemberBody.chat.messages[0].avatar, oldAvatar);

  const beforeReaderChat = await live.chat(beforePost, reader, "Reader before return");
  assert.equal(beforeReaderChat.status, 200, await beforeReaderChat.clone().text());
  const beforeReaderBody = await beforeReaderChat.json() as { message: LiveChatMessage; chat: LiveChatUpdate };
  assert.equal(beforeReaderBody.message.name, "Reader One");
  assert.equal(beforeReaderBody.message.avatar, readerAvatar);

  // Copy before post-snapshot avatar removal, then settle the returned copy.
  const copiedMedia = memoryMedia(liveMedia.objects);
  await backup(original, copy);
  const opRemove = await live.call("/api/profile/operator/remove-media", {
    method: "POST",
    headers: operator.headers,
    body: JSON.stringify({ mediaRef: oldAvatar, expectedRevision: 1 }),
  });
  assert.equal(opRemove.status, 200, await opRemove.clone().text());
  original.close();

  const settled = settleCommunity(copy);
  assert.equal(settled.broadcasts.length, 1);

  const reopened = new DatabaseSync(copy);
  try {
    // Release the broadcasts return hold and start a new live broadcast on the returned site.
    reopened.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .run(`communityReturn:${"a".repeat(64)}:broadcasts`, JSON.stringify({ releasedAt: now() }));
    const freshMember = freshSession(reopened, "member", member);
    const freshReader = freshSession(reopened, "reader", reader);
    const returned = site(reopened, copiedMedia.bucket);

    // The copied pre-return broadcast stays closed after settlement.
    const closedPreReturn = await returned.chat(beforePost, freshMember, "Closed broadcast");
    assert.equal(closedPreReturn.status, 404);
    assert.deepEqual(await closedPreReturn.json(), { error: "live_chat_closed" });

    // On a new post-return broadcast, held avatars are withheld while eligible chat works.
    const afterPost = openLive(reopened, "after", now());
    const afterMemberChat = await returned.chat(afterPost, freshMember, "After return");
    assert.equal(afterMemberChat.status, 200, await afterMemberChat.clone().text());
    const afterMemberBody = await afterMemberChat.json() as { message: LiveChatMessage; chat: LiveChatUpdate };
    assert.equal(afterMemberBody.message.authorId, member.authorId);
    assert.equal(afterMemberBody.message.isHost, false);
    assert.equal(afterMemberBody.message.name, "Member One");
    assert.equal(afterMemberBody.message.text, "After return");
    assert.equal(Object.hasOwn(afterMemberBody.message, "avatar"), false);
    assert.equal(afterMemberBody.chat.messages.length, 1);
    assert.equal(Object.hasOwn(afterMemberBody.chat.messages[0], "avatar"), false);
    assert.equal(JSON.stringify(afterMemberBody).includes(oldAvatar), false);

    const afterReaderChat = await returned.chat(afterPost, freshReader, "Reader after return");
    assert.equal(afterReaderChat.status, 200, await afterReaderChat.clone().text());
    const afterReaderBody = await afterReaderChat.json() as { message: LiveChatMessage; chat: LiveChatUpdate };
    assert.equal(afterReaderBody.message.authorId, reader.authorId);
    assert.equal(afterReaderBody.message.name, "Reader One");
    assert.equal(afterReaderBody.message.text, "Reader after return");
    assert.equal(Object.hasOwn(afterReaderBody.message, "avatar"), false);
    assert.equal(afterReaderBody.chat.messages.length, 2);
    assert.equal(JSON.stringify(afterReaderBody).includes(oldAvatar), false);
    assert.equal(JSON.stringify(afterReaderBody).includes(readerAvatar), false);

    // A fresh consented avatar upload is sent in subsequent live chat; old avatar stays withheld.
    const freshUpload = await returned.save(freshMember, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 1,
      displayName: "Member One",
      bio: "Initial bio",
      avatarRef: null,
      coverRef: null,
      uploads: { avatar: pixel(10, 20, 30) },
    });
    assert.equal(freshUpload.status, 200, await freshUpload.clone().text());
    const freshAvatar = (await freshUpload.json() as ProfileMutationReceipt).profile.avatarRef!;
    assert.ok(freshAvatar && freshAvatar !== oldAvatar);

    clockOffset += 1_500;
    const afterUploadChat = await returned.chat(afterPost, freshMember, "With fresh avatar");
    assert.equal(afterUploadChat.status, 200, await afterUploadChat.clone().text());
    const afterUploadBody = await afterUploadChat.json() as { message: LiveChatMessage; chat: LiveChatUpdate };
    assert.equal(afterUploadBody.message.name, "Member One");
    assert.equal(afterUploadBody.message.text, "With fresh avatar");
    assert.equal(afterUploadBody.message.avatar, freshAvatar);
    assert.equal(JSON.stringify(afterUploadBody).includes(oldAvatar), false);

    // Clearing one hold key restores that avatar in subsequent live chat.
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?")
      .run(`communityReturn:profileMedia:${communityId}:${readerAvatar}`);
    clockOffset += 1_500;
    const afterReleaseChat = await returned.chat(afterPost, freshReader, "Restored avatar");
    assert.equal(afterReleaseChat.status, 200, await afterReleaseChat.clone().text());
    const afterReleaseBody = await afterReleaseChat.json() as { message: LiveChatMessage; chat: LiveChatUpdate };
    assert.equal(afterReleaseBody.message.name, "Reader One");
    assert.equal(afterReleaseBody.message.text, "Restored avatar");
    assert.equal(afterReleaseBody.message.avatar, readerAvatar);
  } finally {
    reopened.close();
  }
});
