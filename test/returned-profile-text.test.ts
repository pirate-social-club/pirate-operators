// A stopped copy can predate a member clearing display_name or bio.
// Withhold restored public text reversibly after return without destroying
// community_profiles rows, allowing stale saves, suppressing ordinary restarts,
// blanking later post-return mutation receipts, or weakening profile media holds.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { holdReturnedProfileText } from "../deploy/linux/community-return-profile-text.ts";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { LIVE_BROADCAST_VERSION } from "../packages/community/live.ts";
import type { LiveChatMessage, LiveChatUpdate } from "../packages/community/live-chat.ts";
import type {
  OwnerProfile,
  ProfileMutationReceipt,
  PublicProfile,
} from "../packages/community-profile/contracts.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { rewardWinners } from "../packages/rewards/winners.ts";
import { communityFetch, type CommunityEnv } from "../services/community-application.ts";
import { discussionSite } from "./fixtures/returned-comments.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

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

async function readJson<T>(response: Response, label: string): Promise<T> {
  if (response.status !== 200) {
    assert.equal(response.status, 200, `${label}: ${await response.text()}`);
  }
  return await response.json() as T;
}

test("returned profile text is withheld across ordinary, named, batch and direct SQL projections until revalidated or replaced", async t => {
  const folder = await mkdtemp(join(tmpdir(), "returned-profile-text-"));
  const copy = join(folder, "before.sqlite");
  const normal = join(folder, "normal.sqlite");
  const original = new DatabaseSync(":memory:");
  t.after(async () => {
    if (original.isOpen) original.close();
    await rm(folder, { recursive: true, force: true });
  });

  const { ports, config, origin, operator, member, reader, song } = await discussionSite(original);
  const { communityId } = config;
  const namedOrigin = "https://site.eth.limo";
  const namedConfig = {
    ...config,
    configurationRevision: 2,
    app: { ...config.app, memberOrigins: [namedOrigin] },
  };
  const namedScope = "named-member:" + hashJson([ports.deployment!.planId, namedConfig, namedOrigin]);
  const namedPorts = {
    ...ports,
    configuration: async () => namedConfig,
    freshConfiguration: async () => namedConfig,
    settledConfiguration: async () => namedConfig,
    publicReads: {
      ...ports.publicReads!,
      configurationHistory: async () => [config, namedConfig],
    },
  };

  for (const file of ["0011_manual_rewards.sql", "0024_reward_claim_expiry.sql", "0029_live.sql"]) {
    original.exec(await readFile(new URL(`../apps/community-wizard/infra/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;

  function seedOrdinarySession(db: DatabaseSync, role: "operator" | "member" | "reader", account: typeof member, tag: string) {
    const token = hashText(`ord-${role}-${tag}`).slice(2);
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .run(hashText(token), communityId, origin, role, role, account.headers["x-csrf-token"], now() + 300_000);
    return { ...account, headers: { ...account.headers, cookie: "__Host-community_session=" + token } };
  }

  function seedNamedSession(db: DatabaseSync, role: "member" | "reader", wallet: string, tag: string) {
    const token = hashText(`named-${role}-${tag}`).slice(2);
    const until = now() + 600_000;
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)")
      .run(hashText(token), communityId, namedScope, role, role, `until:${until}:${wallet.toLowerCase()}`, until);
    return {
      headers: {
        origin: namedOrigin,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      readHeaders: {
        origin: namedOrigin,
        authorization: `Bearer ${token}`,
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

  function site(db: DatabaseSync, media: R2Bucket) {
    const DB = sqliteD1(db) as unknown as D1Database;
    const env = {
      DB,
      MEDIA: media,
      COMMUNITY_NAME: "Discussion",
      LIVE_HOST_WALLET: config.controller,
    } as CommunityEnv;
    const call = (path: string, init: RequestInit = {}) =>
      communityFetch(new Request(origin + path, init), env, { ...namedPorts, now });
    return {
      DB,
      call,
      save(account: typeof member, body: object) {
        return call("/api/profile/owner", {
          method: "PUT",
          headers: account.headers,
          body: JSON.stringify(body),
        });
      },
      saveNamed(namedSession: ReturnType<typeof seedNamedSession>, body: object) {
        return call("/api/named/actions/profile/owner", {
          method: "PUT",
          headers: namedSession.headers,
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
      chatNamed(postId: string, namedSession: ReturnType<typeof seedNamedSession>, text: string) {
        return call(`/api/named/actions/live-chat/${postId}`, {
          method: "POST",
          headers: { ...namedSession.headers, "x-live-chat": "start" },
          body: JSON.stringify({ requestId: crypto.randomUUID(), text }),
        });
      },
    };
  }

  const memberWallet = `0x${"6".repeat(40)}`;
  const readerWallet = `0x${"7".repeat(40)}`;
  const liveMedia = memoryMedia();
  const live = site(original, liveMedia.bucket);

  // 1. Fresh install: save display_name, bio, and media on member and reader.
  const memberMutation = crypto.randomUUID();
  const memberPayload = {
    mutationId: memberMutation,
    expectedRevision: 0,
    displayName: "Member One",
    bio: "Initial bio",
    avatarRef: null,
    coverRef: null,
    uploads: { avatar: pixel(10, 20, 30), cover: pixel(40, 50, 60) },
  };
  const memberReceipt = await readJson<ProfileMutationReceipt>(
    await live.save(member, memberPayload),
    "initial member save",
  );
  const oldAvatar = memberReceipt.profile.avatarRef!;
  const oldCover = memberReceipt.profile.coverRef!;
  assert.equal(memberReceipt.profile.displayName, "Member One");
  assert.equal(memberReceipt.profile.bio, "Initial bio");
  assert.equal(Object.hasOwn(memberReceipt.profile, "returnHeld"), false);
  assert.ok(oldAvatar && oldCover);

  const readerMutation = crypto.randomUUID();
  const readerReceipt = await readJson<ProfileMutationReceipt>(
    await live.save(reader, {
      mutationId: readerMutation,
      expectedRevision: 0,
      displayName: "Reader One",
      bio: "Reader bio",
      avatarRef: null,
      coverRef: null,
      uploads: { avatar: pixel(70, 80, 90) },
    }),
    "initial reader save",
  );
  const readerAvatar = readerReceipt.profile.avatarRef!;
  assert.ok(readerAvatar);

  // Seed direct SQL consumers before backup: discussion comments and reward winners.
  original.prepare(
    `INSERT INTO song_comments(id,community_id,post_id,parent_id,root_seq,account_id,created_at,body)
     VALUES(?,?,?,NULL,NULL,?,?,?)`,
  ).run(hashText("c-member").slice(2), communityId, song.postId, "member", now(), "Member comment");
  original.prepare(
    `INSERT INTO song_comments(id,community_id,post_id,parent_id,root_seq,account_id,created_at,body)
     VALUES(?,?,?,NULL,NULL,?,?,?)`,
  ).run(hashText("c-reader").slice(2), communityId, song.postId, "reader", now() + 1, "Reader comment");

  const rewardStore = new RewardStore(live.DB, rewardTestProfile);
  await rewardStore.init();
  original.prepare(
    `INSERT INTO reward_offers(
       program_id,offer_id,drawing_id,song_key,cutoff_at,opens_at,purchase_hash,ticket_ids_json,
       input_hash,purchase_evidence,state,settled_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,'settled',?)`,
  ).run(rewardTestProfile.programId, "offer-1", "draw-1", song.postId, now() - 10_000, now() - 20_000,
    hashText("ph"), "[]", hashText("ih"), "{}", now() - 5_000);
  original.prepare(
    `INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state)
     VALUES(?,?,?,?,?,'1000','0','unclaimed')`,
  ).run("cred-member", rewardTestProfile.programId, "offer-1", "member", memberWallet);
  original.prepare(
    `INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state)
     VALUES(?,?,?,?,?,'1000','0','unclaimed')`,
  ).run("cred-reader", rewardTestProfile.programId, "offer-1", "reader", readerWallet);

  // Positive fresh-install control across projections (including configurationHistory Rev 1 + Rev 2).
  const preNamedMember = seedNamedSession(original, "member", memberWallet, "pre");
  const preSingle = await readJson<PublicProfile>(
    await live.call(`/api/public/authors/${member.authorId}`),
    "pre single",
  );
  assert.equal(preSingle.displayName, "Member One");
  assert.equal(preSingle.bio, "Initial bio");
  assert.equal(Object.hasOwn(preSingle, "returnHeld"), false);
  const preNamedOwner = await readJson<OwnerProfile>(
    await live.call("/api/named/actions/profile/owner", {
      headers: preNamedMember.readHeaders,
    }),
    "pre named owner",
  );
  assert.equal(preNamedOwner.profile.displayName, "Member One");
  assert.equal(preNamedOwner.profile.bio, "Initial bio");
  assert.equal(Object.hasOwn(preNamedOwner.profile, "returnHeld"), false);
  const preThread = await readJson<{ comments: { authorId: string; handle: string }[] }>(
    await live.call(`/api/public/posts/${song.postId}/engagement`),
    "pre thread",
  );
  assert.equal(preThread.comments.find(c => c.authorId === member.authorId)?.handle, "Member One");
  const preWinners = await rewardWinners(rewardStore, communityId, now());
  assert.equal(preWinners.drawings[0]!.winners.find(w => w.id === "cred-member")?.name, "Member One");

  // 2. Take backup copy while display_name and bio are populated.
  const copiedProfileRows = original.prepare("SELECT * FROM community_profiles ORDER BY account_id").all();
  await backup(original, copy);
  const copiedMedia = memoryMedia(liveMedia.objects);

  // Member clears display_name and bio AFTER backup on the original server.
  await readJson<ProfileMutationReceipt>(
    await live.save(member, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 1,
      displayName: null,
      bio: null,
      avatarRef: null,
      coverRef: null,
    }),
    "post-copy clear",
  );
  const clearedPublic = await readJson<PublicProfile>(
    await live.call(`/api/public/authors/${member.authorId}`),
    "cleared public",
  );
  assert.equal(clearedPublic.displayName, null);
  assert.equal(clearedPublic.bio, null);
  await backup(original, normal);
  original.close();

  // 3. Ordinary restart must NOT suppress surviving display_name, bio, or media, nor set returnHeld.
  const restarted = new DatabaseSync(normal);
  try {
    const up = site(restarted, liveMedia.bucket);
    const readerPublic = await readJson<PublicProfile>(
      await up.call(`/api/public/authors/${reader.authorId}`),
      "restart reader public",
    );
    assert.equal(readerPublic.displayName, "Reader One");
    assert.equal(readerPublic.bio, "Reader bio");
    assert.equal(readerPublic.avatarRef, readerAvatar);
    assert.equal(Object.hasOwn(readerPublic, "returnHeld"), false);
    const upReaderOwner = await readJson<OwnerProfile>(
      await up.call("/api/profile/owner", { headers: reader.headers }),
      "restart reader owner",
    );
    assert.equal(Object.hasOwn(upReaderOwner.profile, "returnHeld"), false);
    const upThread = await readJson<{ comments: { authorId: string; handle: string }[] }>(
      await up.call(`/api/public/posts/${song.postId}/engagement`),
      "restart thread",
    );
    assert.equal(upThread.comments.find(c => c.authorId === reader.authorId)?.handle, "Reader One");
    const upWinners = await rewardWinners(new RewardStore(up.DB, rewardTestProfile), communityId, now());
    assert.equal(upWinners.drawings[0]!.winners.find(w => w.id === "cred-reader")?.name, "Reader One");
  } finally {
    restarted.close();
  }

  // 4. Return from copy: settle + holdReturnedProfileText is idempotent across return, restart, repeat return.
  for (const phase of ["return", "restart", "repeat return"]) {
    if (phase !== "restart") {
      settleCommunity(copy);
      const changed = holdReturnedProfileText(copy);
      assert.equal(changed, phase === "return" ? 2 : 0, phase);
    }
    const restored = new DatabaseSync(copy);
    try {
      const returned = site(restored, copiedMedia.bucket);
      // Rows and media bytes stay intact (no destructive mutation).
      assert.deepEqual(restored.prepare("SELECT * FROM community_profiles ORDER BY account_id").all(), copiedProfileRows, phase);
      assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldAvatar}`), phase);
      assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldCover}`), phase);

      // Ordinary single, batch, and activity endpoints withhold restored display_name, bio, and media, and omit returnHeld.
      const single = await readJson<PublicProfile>(
        await returned.call(`/api/public/authors/${member.authorId}`),
        `${phase} single`,
      );
      assert.equal(single.revision, 1, phase);
      assert.equal(single.displayName, null, phase);
      assert.equal(single.bio, null, phase);
      assert.equal(single.avatarRef, null, phase);
      assert.equal(single.coverRef, null, phase);
      assert.equal(Object.hasOwn(single, "returnHeld"), false, phase);

      const batch = await readJson<{ profiles: PublicProfile[] }>(
        await returned.call(`/api/public/authors?ids=${member.authorId},${reader.authorId}`),
        `${phase} batch`,
      );
      assert.equal(batch.profiles.length, 2, phase);
      for (const profile of batch.profiles) {
        assert.equal(profile.displayName, null, phase);
        assert.equal(profile.bio, null, phase);
        assert.equal(profile.avatarRef, null, phase);
        assert.equal(profile.coverRef, null, phase);
        assert.equal(Object.hasOwn(profile, "returnHeld"), false, phase);
      }

      const activity = await readJson<{ profile: PublicProfile }>(
        await returned.call(`/api/public/authors/${member.authorId}/activity`),
        `${phase} activity`,
      );
      assert.equal(activity.profile.displayName, null, phase);
      assert.equal(activity.profile.bio, null, phase);
      assert.equal(activity.profile.avatarRef, null, phase);
      assert.equal(activity.profile.coverRef, null, phase);
      assert.equal(Object.hasOwn(activity.profile, "returnHeld"), false, phase);

      // Existing media holds stay active.
      assert.equal((await returned.call(oldAvatar)).status, 404, phase);
      assert.equal((await returned.call(oldCover)).status, 404, phase);
      assert.equal((await returned.call(readerAvatar)).status, 404, phase);
    } finally {
      restored.close();
    }
  }

  // 5. Post-return checks: named, receipts, direct SQL projections, stale saves, repeated saves, revalidation, repeat return.
  const reopened = new DatabaseSync(copy);
  try {
    // Releasing unrelated return holds must not clear profile text or media holds.
    for (const work of ["broadcasts", "payouts", "drawings"]) {
      reopened.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
        .run(`communityReturn:${"a".repeat(64)}:${work}`, JSON.stringify({ releasedAt: now() }));
    }
    const returned = site(reopened, copiedMedia.bucket);
    const freshOperator = seedOrdinarySession(reopened, "operator", operator, "post");
    const freshMember = seedOrdinarySession(reopened, "member", member, "post");
    const freshReader = seedOrdinarySession(reopened, "reader", reader, "post");
    const namedMember = seedNamedSession(reopened, "member", memberWallet, "post");
    const namedReader = seedNamedSession(reopened, "reader", readerWallet, "post");

    // Ordinary and named owner profile signal returnHeld: true while withholding restored text and media.
    const ownerOrd = await readJson<OwnerProfile>(
      await returned.call("/api/profile/owner", { headers: freshMember.headers }),
      "held owner ordinary",
    );
    assert.equal(ownerOrd.profile.revision, 1);
    assert.equal(ownerOrd.profile.displayName, null);
    assert.equal(ownerOrd.profile.bio, null);
    assert.equal(ownerOrd.profile.avatarRef, null);
    assert.equal(ownerOrd.profile.coverRef, null);
    assert.equal(ownerOrd.profile.returnHeld, true);

    const readerOwnerOrd = await readJson<OwnerProfile>(
      await returned.call("/api/profile/owner", { headers: freshReader.headers }),
      "held reader owner",
    );
    assert.equal(readerOwnerOrd.profile.displayName, null);
    assert.equal(readerOwnerOrd.profile.bio, null);
    assert.equal(readerOwnerOrd.profile.returnHeld, true);

    const ownerNamed = await readJson<OwnerProfile>(
      await returned.call("/api/named/actions/profile/owner", {
        headers: namedMember.readHeaders,
      }),
      "held owner named",
    );
    assert.deepEqual(ownerNamed.profile, ownerOrd.profile);

    // Pre-return mutation receipts withhold text and media and omit returnHeld.
    const oldReceiptOrd = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/profile/owner/mutations/${memberMutation}`, {
        headers: freshMember.headers,
      }),
      "old receipt ordinary",
    );
    assert.equal(oldReceiptOrd.receipt.profile.displayName, null);
    assert.equal(oldReceiptOrd.receipt.profile.bio, null);
    assert.equal(oldReceiptOrd.receipt.profile.avatarRef, null);
    assert.equal(oldReceiptOrd.receipt.profile.coverRef, null);
    assert.equal(Object.hasOwn(oldReceiptOrd.receipt.profile, "returnHeld"), false);

    const oldReceiptNamed = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/named/actions/profile/owner/mutations/${memberMutation}`, {
        headers: namedMember.readHeaders,
      }),
      "old receipt named",
    );
    assert.deepEqual(oldReceiptNamed.receipt, oldReceiptOrd.receipt);

    // Direct SQL projection 1: discussion handles fall back to authorId on ordinary and named reads.
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?")
      .run(`communityReturn:songComments:${communityId}:${song.postId}`);
    const threadOrd = await readJson<{ comments: { authorId: string; handle: string }[] }>(
      await returned.call(`/api/public/posts/${song.postId}/engagement`),
      "held thread ordinary",
    );
    assert.equal(threadOrd.comments.find(c => c.authorId === member.authorId)?.handle, member.authorId);
    assert.equal(threadOrd.comments.find(c => c.authorId === reader.authorId)?.handle, reader.authorId);
    const threadNamed = await readJson<{ comments: { authorId: string; handle: string }[] }>(
      await returned.call(`/api/named/actions/posts/${song.postId}/engagement`, {
        headers: namedMember.readHeaders,
      }),
      "held thread named",
    );
    assert.equal(threadNamed.comments.find(c => c.authorId === member.authorId)?.handle, member.authorId);
    assert.equal(threadNamed.comments.find(c => c.authorId === reader.authorId)?.handle, reader.authorId);

    // Direct SQL projection 2: live chat withholds restored display_name and avatar on ordinary and named routes.
    const livePost = openLive(reopened, "post-return", now());
    const chatOrdBody = await readJson<{ message: LiveChatMessage; chat: LiveChatUpdate }>(
      await returned.chat(livePost, freshMember, "Ordinary chat"),
      "held chat ordinary",
    );
    assert.equal(chatOrdBody.message.name, "");
    assert.equal(Object.hasOwn(chatOrdBody.message, "avatar"), false);

    clockOffset += 1_500;
    const chatNamedBody = await readJson<{ message: LiveChatMessage; chat: LiveChatUpdate }>(
      await returned.chatNamed(livePost, namedReader, "Named chat"),
      "held chat named",
    );
    assert.equal(chatNamedBody.message.name, "");
    assert.equal(Object.hasOwn(chatNamedBody.message, "avatar"), false);

    // Direct SQL projection 3: reward winners withholds restored display_name.
    const heldWinners = await rewardWinners(new RewardStore(returned.DB, rewardTestProfile), communityId, now());
    assert.equal(heldWinners.drawings[0]!.winners.find(w => w.id === "cred-member")?.name, null);
    assert.equal(heldWinners.drawings[0]!.winners.find(w => w.id === "cred-reader")?.name, null);

    // Direct SQL projection 4: operator blocked accounts list withholds restored display_name while keeping authorId.
    reopened.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
      .run(blockKey("reader"), String(now()));
    const blockedList = await readJson<{ accounts: { authorId: string; displayName: string | null }[] }>(
      await returned.call("/api/profile/operator/blocked", {
        headers: freshOperator.headers,
      }),
      "held blocked list",
    );
    assert.deepEqual(blockedList.accounts, [{ authorId: reader.authorId, displayName: null }]);
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?").run(blockKey("reader"));

    // Stale saves must NOT succeed or clear the text hold.
    for (const staleRevision of [0, 2]) {
      const staleOrd = await returned.save(freshMember, {
        mutationId: crypto.randomUUID(),
        expectedRevision: staleRevision,
        displayName: "Stale Name",
        bio: "Stale bio",
        avatarRef: null,
        coverRef: null,
      });
      assert.equal(staleOrd.status, 409);
      assert.deepEqual(await staleOrd.json(), { error: "profile_revision_conflict" });

      const staleNamed = await returned.saveNamed(namedMember, {
        mutationId: crypto.randomUUID(),
        expectedRevision: staleRevision,
        displayName: "Stale Named",
        bio: null,
        avatarRef: null,
        coverRef: null,
      });
      assert.equal(staleNamed.status, 409);
      assert.deepEqual(await staleNamed.json(), { error: "profile_revision_conflict" });
    }

    // Replaying the pre-return mutationId returns masked receipt (same hash) or 409 (different hash) without clearing hold.
    const replaySameBody = await readJson<ProfileMutationReceipt>(
      await returned.save(freshMember, memberPayload),
      "pre-return replay same",
    );
    assert.equal(replaySameBody.profile.displayName, null);
    assert.equal(replaySameBody.profile.bio, null);
    assert.equal(replaySameBody.profile.avatarRef, null);
    assert.equal(replaySameBody.profile.coverRef, null);

    const replayDiff = await returned.save(freshMember, {
      ...memberPayload,
      displayName: "Tampered",
    });
    assert.equal(replayDiff.status, 409);
    assert.deepEqual(await replayDiff.json(), { error: "profile_mutation_conflict" });

    // Attempting to re-attach a held media ref fails with 409 and keeps text hold active.
    const reattach = await returned.save(freshMember, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 1,
      displayName: "Member Fresh",
      bio: null,
      avatarRef: oldAvatar,
      coverRef: null,
    });
    assert.equal(reattach.status, 409);
    assert.deepEqual(await reattach.json(), { error: "profile_media_unavailable" });

    // Operator media removal increments revision (1 -> 2) without clearing the text hold, and stale revision 1 fails.
    const opRemove = await returned.call("/api/profile/operator/remove-media", {
      method: "POST",
      headers: freshOperator.headers,
      body: JSON.stringify({ mediaRef: oldCover, expectedRevision: 1 }),
    });
    assert.equal(opRemove.status, 200, await opRemove.clone().text());
    const afterOpRemove = await readJson<PublicProfile>(
      await returned.call(`/api/public/authors/${member.authorId}`),
      "after operator remove-media",
    );
    assert.equal(afterOpRemove.revision, 2);
    assert.equal(afterOpRemove.displayName, null);
    assert.equal(afterOpRemove.bio, null);
    const ownerAfterOpRemove = await readJson<OwnerProfile>(
      await returned.call("/api/profile/owner", { headers: freshMember.headers }),
      "owner after operator remove-media",
    );
    assert.equal(ownerAfterOpRemove.profile.returnHeld, true);

    const staleAfterOpRemove = await returned.saveNamed(namedMember, {
      mutationId: crypto.randomUUID(),
      expectedRevision: 1,
      displayName: "Stale After Remove",
      bio: null,
      avatarRef: null,
      coverRef: null,
    });
    assert.equal(staleAfterOpRemove.status, 409);
    assert.deepEqual(await staleAfterOpRemove.json(), { error: "profile_revision_conflict" });

    // Fresh replacement via named route (expectedRevision: 2 -> 3) clears active text hold and returnHeld
    // without unmasking rev 1 receipt or old media.
    const replacementMutation = crypto.randomUUID();
    const replacementPayload = {
      mutationId: replacementMutation,
      expectedRevision: 2,
      displayName: "Member Fresh",
      bio: "Fresh bio 1",
      avatarRef: null,
      coverRef: null,
    };
    const replacedBody = await readJson<ProfileMutationReceipt>(
      await returned.saveNamed(namedMember, replacementPayload),
      "first post-return save",
    );
    assert.equal(replacedBody.profile.revision, 3);
    assert.equal(replacedBody.profile.displayName, "Member Fresh");
    assert.equal(replacedBody.profile.bio, "Fresh bio 1");

    const ownerAfterReplace = await readJson<OwnerProfile>(
      await returned.call("/api/profile/owner", { headers: freshMember.headers }),
      "owner after replace",
    );
    assert.equal(ownerAfterReplace.profile.displayName, "Member Fresh");
    assert.equal(ownerAfterReplace.profile.bio, "Fresh bio 1");
    assert.equal(Object.hasOwn(ownerAfterReplace.profile, "returnHeld"), false);

    const memberAfterReplace = await readJson<PublicProfile>(
      await returned.call(`/api/public/authors/${member.authorId}`),
      "public after replace",
    );
    assert.equal(memberAfterReplace.displayName, "Member Fresh");
    assert.equal(memberAfterReplace.bio, "Fresh bio 1");
    assert.equal(memberAfterReplace.avatarRef, null);
    assert.equal((await returned.call(oldAvatar)).status, 404);
    assert.ok(copiedMedia.objects.has(`profile-media/${communityId}${oldAvatar}`));

    // Old pre-return mutation receipt stays masked even after replacement; first post-return receipt is visible.
    const oldReceiptAfterReplace = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/named/actions/profile/owner/mutations/${memberMutation}`, {
        headers: namedMember.readHeaders,
      }),
      "old receipt after first replace",
    );
    assert.equal(oldReceiptAfterReplace.receipt.profile.displayName, null);
    assert.equal(oldReceiptAfterReplace.receipt.profile.bio, null);
    const firstPostReturnReceipt = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/named/actions/profile/owner/mutations/${replacementMutation}`, {
        headers: namedMember.readHeaders,
      }),
      "first post-return receipt",
    );
    assert.equal(firstPostReturnReceipt.receipt.profile.displayName, "Member Fresh");
    assert.equal(firstPostReturnReceipt.receipt.profile.bio, "Fresh bio 1");

    // Repeated post-return saves (3 -> 4 and 4 -> 5) must NOT advance heldRevision or blank earlier post-return receipts.
    const secondPostReturnMutation = crypto.randomUUID();
    const secondPostReturnPayload = {
      mutationId: secondPostReturnMutation,
      expectedRevision: 3,
      displayName: "Member Twice",
      bio: "Fresh bio 2",
      avatarRef: null,
      coverRef: null,
    };
    const secondReplaced = await readJson<ProfileMutationReceipt>(
      await returned.save(freshMember, secondPostReturnPayload),
      "second post-return save",
    );
    assert.equal(secondReplaced.profile.revision, 4);
    assert.equal(secondReplaced.profile.displayName, "Member Twice");
    assert.equal(secondReplaced.profile.bio, "Fresh bio 2");

    // First post-return receipt (rev 3) stays intact on ordinary GET, named GET, and idempotent PUT replay.
    const rev3ReceiptOrd = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/profile/owner/mutations/${replacementMutation}`, {
        headers: freshMember.headers,
      }),
      "rev 3 receipt ordinary after rev 4 save",
    );
    assert.equal(rev3ReceiptOrd.receipt.profile.displayName, "Member Fresh");
    assert.equal(rev3ReceiptOrd.receipt.profile.bio, "Fresh bio 1");
    const rev3ReceiptNamed = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/named/actions/profile/owner/mutations/${replacementMutation}`, {
        headers: namedMember.readHeaders,
      }),
      "rev 3 receipt named after rev 4 save",
    );
    assert.equal(rev3ReceiptNamed.receipt.profile.displayName, "Member Fresh");
    assert.equal(rev3ReceiptNamed.receipt.profile.bio, "Fresh bio 1");
    const rev3ReplayPut = await readJson<ProfileMutationReceipt>(
      await returned.saveNamed(namedMember, replacementPayload),
      "rev 3 idempotent PUT replay after rev 4 save",
    );
    assert.equal(rev3ReplayPut.profile.displayName, "Member Fresh");
    assert.equal(rev3ReplayPut.profile.bio, "Fresh bio 1");

    // Pre-return rev 1 receipt remains masked after second post-return save.
    const oldReceiptAfterSecond = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/profile/owner/mutations/${memberMutation}`, {
        headers: freshMember.headers,
      }),
      "rev 1 receipt after rev 4 save",
    );
    assert.equal(oldReceiptAfterSecond.receipt.profile.displayName, null);
    assert.equal(oldReceiptAfterSecond.receipt.profile.bio, null);

    // Third post-return save (4 -> 5) keeps both rev 3 and rev 4 receipts intact while rev 1 stays masked.
    const thirdPostReturnMutation = crypto.randomUUID();
    const thirdReplaced = await readJson<ProfileMutationReceipt>(
      await returned.saveNamed(namedMember, {
        mutationId: thirdPostReturnMutation,
        expectedRevision: 4,
        displayName: "Member Thrice",
        bio: "Fresh bio 3",
        avatarRef: null,
        coverRef: null,
      }),
      "third post-return save",
    );
    assert.equal(thirdReplaced.profile.revision, 5);
    assert.equal(thirdReplaced.profile.displayName, "Member Thrice");

    const rev3AfterThird = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/profile/owner/mutations/${replacementMutation}`, {
        headers: freshMember.headers,
      }),
      "rev 3 receipt after rev 5 save",
    );
    assert.equal(rev3AfterThird.receipt.profile.displayName, "Member Fresh");
    assert.equal(rev3AfterThird.receipt.profile.bio, "Fresh bio 1");
    const rev4AfterThird = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/named/actions/profile/owner/mutations/${secondPostReturnMutation}`, {
        headers: namedMember.readHeaders,
      }),
      "rev 4 receipt after rev 5 save",
    );
    assert.equal(rev4AfterThird.receipt.profile.displayName, "Member Twice");
    assert.equal(rev4AfterThird.receipt.profile.bio, "Fresh bio 2");
    const rev4ReplayPut = await readJson<ProfileMutationReceipt>(
      await returned.save(freshMember, secondPostReturnPayload),
      "rev 4 idempotent PUT replay after rev 5 save",
    );
    assert.equal(rev4ReplayPut.profile.displayName, "Member Twice");
    assert.equal(rev4ReplayPut.profile.bio, "Fresh bio 2");
    const rev1AfterThird = await readJson<{ receipt: ProfileMutationReceipt }>(
      await returned.call(`/api/named/actions/profile/owner/mutations/${memberMutation}`, {
        headers: namedMember.readHeaders,
      }),
      "rev 1 receipt after rev 5 save",
    );
    assert.equal(rev1AfterThird.receipt.profile.displayName, null);
    assert.equal(rev1AfterThird.receipt.profile.bio, null);

    // Direct SQL projections reflect Member Thrice while keeping Reader withheld.
    const threadAfterReplace = await readJson<{ comments: { authorId: string; handle: string }[] }>(
      await returned.call(`/api/public/posts/${song.postId}/engagement`),
      "thread after replace",
    );
    assert.equal(threadAfterReplace.comments.find(c => c.authorId === member.authorId)?.handle, "Member Thrice");
    assert.equal(threadAfterReplace.comments.find(c => c.authorId === reader.authorId)?.handle, reader.authorId);

    clockOffset += 1_500;
    const chatAfterReplace = await readJson<{ message: LiveChatMessage }>(
      await returned.chat(livePost, freshMember, "After replace"),
      "chat after replace",
    );
    assert.equal(chatAfterReplace.message.name, "Member Thrice");

    const winnersAfterReplace = await rewardWinners(new RewardStore(returned.DB, rewardTestProfile), communityId, now());
    assert.equal(winnersAfterReplace.drawings[0]!.winners.find(w => w.id === "cred-member")?.name, "Member Thrice");
    assert.equal(winnersAfterReplace.drawings[0]!.winners.find(w => w.id === "cred-reader")?.name, null);

    // Revalidation: deleting reader's text hold restores untouched display_name and bio while preserving media hold.
    // Because readerAvatar is still held, owner.profile.returnHeld stays true until media hold is also cleared.
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?")
      .run(`communityReturn:profileText:${communityId}:reader`);
    const readerRestored = await readJson<PublicProfile>(
      await returned.call(`/api/public/authors/${reader.authorId}`),
      "reader restored public",
    );
    assert.equal(readerRestored.displayName, "Reader One");
    assert.equal(readerRestored.bio, "Reader bio");
    assert.equal(readerRestored.avatarRef, null);
    assert.equal((await returned.call(readerAvatar)).status, 404);

    const readerOwnerMediaStillHeld = await readJson<OwnerProfile>(
      await returned.call("/api/profile/owner", { headers: freshReader.headers }),
      "reader owner with media still held",
    );
    assert.equal(readerOwnerMediaStillHeld.profile.displayName, "Reader One");
    assert.equal(readerOwnerMediaStillHeld.profile.returnHeld, true);

    const threadAfterRevalidate = await readJson<{ comments: { authorId: string; handle: string }[] }>(
      await returned.call(`/api/public/posts/${song.postId}/engagement`),
      "thread after revalidate",
    );
    assert.equal(threadAfterRevalidate.comments.find(c => c.authorId === reader.authorId)?.handle, "Reader One");

    clockOffset += 1_500;
    const chatAfterRevalidate = await readJson<{ message: LiveChatMessage }>(
      await returned.chatNamed(livePost, namedReader, "After revalidate"),
      "chat after revalidate",
    );
    assert.equal(chatAfterRevalidate.message.name, "Reader One");

    const winnersAfterRevalidate = await rewardWinners(new RewardStore(returned.DB, rewardTestProfile), communityId, now());
    assert.equal(winnersAfterRevalidate.drawings[0]!.winners.find(w => w.id === "cred-reader")?.name, "Reader One");

    reopened.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
      .run(blockKey("reader"), String(now()));
    const blockedAfterRevalidate = await readJson<{ accounts: { authorId: string; displayName: string | null }[] }>(
      await returned.call("/api/profile/operator/blocked", {
        headers: freshOperator.headers,
      }),
      "blocked after revalidate",
    );
    assert.deepEqual(blockedAfterRevalidate.accounts, [{ authorId: reader.authorId, displayName: "Reader One" }]);
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?").run(blockKey("reader"));

    // Clearing reader's media hold too clears returnHeld completely on owner read.
    reopened.prepare("DELETE FROM karaoke_state WHERE key=?")
      .run(`communityReturn:profileMedia:${communityId}:${readerAvatar}`);
    const readerOwnerFullyRevalidated = await readJson<OwnerProfile>(
      await returned.call("/api/profile/owner", { headers: freshReader.headers }),
      "reader owner fully revalidated",
    );
    assert.equal(readerOwnerFullyRevalidated.profile.displayName, "Reader One");
    assert.equal(readerOwnerFullyRevalidated.profile.avatarRef, readerAvatar);
    assert.equal(Object.hasOwn(readerOwnerFullyRevalidated.profile, "returnHeld"), false);

    // Subsequent return after repeated post-return saves re-holds Member Thrice (rev 5) and Reader One (rev 1)
    // and masks all pre-second-return receipts (rev 1, 3, 4, 5), then repeated saves after return 2 keep rev 6 intact.
    const secondCopy = join(folder, "second.sqlite");
    await backup(reopened, secondCopy);
    assert.equal(holdReturnedProfileText(secondCopy), 2);
    assert.equal(holdReturnedProfileText(secondCopy), 0);
    const repeatDb = new DatabaseSync(secondCopy);
    try {
      const repeatSite = site(repeatDb, copiedMedia.bucket);
      const repeatMemberSession = seedOrdinarySession(repeatDb, "member", member, "repeat2");
      const repeatNamedMember = seedNamedSession(repeatDb, "member", memberWallet, "repeat2");
      const repeatMember = await readJson<PublicProfile>(
        await repeatSite.call(`/api/public/authors/${member.authorId}`),
        "repeat2 public member",
      );
      assert.equal(repeatMember.revision, 5);
      assert.equal(repeatMember.displayName, null);
      assert.equal(repeatMember.bio, null);
      const repeatOwner = await readJson<OwnerProfile>(
        await repeatSite.call("/api/profile/owner", { headers: repeatMemberSession.headers }),
        "repeat2 owner member",
      );
      assert.equal(repeatOwner.profile.returnHeld, true);
      for (const priorId of [memberMutation, replacementMutation, secondPostReturnMutation, thirdPostReturnMutation]) {
        const masked = await readJson<{ receipt: ProfileMutationReceipt }>(
          await repeatSite.call(`/api/named/actions/profile/owner/mutations/${priorId}`, {
            headers: repeatNamedMember.readHeaders,
          }),
          `repeat2 masked receipt ${priorId}`,
        );
        assert.equal(masked.receipt.profile.displayName, null);
        assert.equal(masked.receipt.profile.bio, null);
      }

      // Two saves after the second return (5 -> 6 and 6 -> 7): rev 6 stays visible after rev 7, while rev 1/3/4/5 stay masked.
      const return2Save1Id = crypto.randomUUID();
      const return2Save1 = await readJson<ProfileMutationReceipt>(
        await repeatSite.save(repeatMemberSession, {
          mutationId: return2Save1Id,
          expectedRevision: 5,
          displayName: "After Return Two A",
          bio: "Bio 2A",
          avatarRef: null,
          coverRef: null,
        }),
        "return2 save 1",
      );
      assert.equal(return2Save1.profile.revision, 6);
      assert.equal(return2Save1.profile.displayName, "After Return Two A");

      const return2Save2Id = crypto.randomUUID();
      const return2Save2 = await readJson<ProfileMutationReceipt>(
        await repeatSite.saveNamed(repeatNamedMember, {
          mutationId: return2Save2Id,
          expectedRevision: 6,
          displayName: "After Return Two B",
          bio: "Bio 2B",
          avatarRef: null,
          coverRef: null,
        }),
        "return2 save 2",
      );
      assert.equal(return2Save2.profile.revision, 7);
      assert.equal(return2Save2.profile.displayName, "After Return Two B");

      const repeatOwnerAfter2 = await readJson<OwnerProfile>(
        await repeatSite.call("/api/profile/owner", { headers: repeatMemberSession.headers }),
        "repeat2 owner after saves",
      );
      assert.equal(repeatOwnerAfter2.profile.displayName, "After Return Two B");
      assert.equal(Object.hasOwn(repeatOwnerAfter2.profile, "returnHeld"), false);

      const r2Receipt1 = await readJson<{ receipt: ProfileMutationReceipt }>(
        await repeatSite.call(`/api/profile/owner/mutations/${return2Save1Id}`, {
          headers: repeatMemberSession.headers,
        }),
        "return2 rev 6 receipt after rev 7 save",
      );
      assert.equal(r2Receipt1.receipt.profile.displayName, "After Return Two A");
      assert.equal(r2Receipt1.receipt.profile.bio, "Bio 2A");

      const r2Receipt2 = await readJson<{ receipt: ProfileMutationReceipt }>(
        await repeatSite.call(`/api/named/actions/profile/owner/mutations/${return2Save2Id}`, {
          headers: repeatNamedMember.readHeaders,
        }),
        "return2 rev 7 receipt",
      );
      assert.equal(r2Receipt2.receipt.profile.displayName, "After Return Two B");
      assert.equal(r2Receipt2.receipt.profile.bio, "Bio 2B");

      const r2PriorMasked = await readJson<{ receipt: ProfileMutationReceipt }>(
        await repeatSite.call(`/api/named/actions/profile/owner/mutations/${thirdPostReturnMutation}`, {
          headers: repeatNamedMember.readHeaders,
        }),
        "return2 rev 5 receipt stays masked",
      );
      assert.equal(r2PriorMasked.receipt.profile.displayName, null);
      assert.equal(r2PriorMasked.receipt.profile.bio, null);
    } finally {
      repeatDb.close();
    }
  } finally {
    reopened.close();
  }
});
