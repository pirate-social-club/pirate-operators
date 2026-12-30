import test from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "viem";
import { communityRuntime } from "./community-runtime.ts";
import { saveSongArtwork } from "../packages/community/song-artwork.ts";
import { bindMemberAction, type AccountSession } from "../packages/community/accounts.ts";
import { CommunityError, hashText, publicId } from "../packages/community/common.ts";
import {
  reserveSubmission,
  reserveOwnerSubmission,
  sealSubmission,
  ownedSubmission,
  type SubmissionProfile,
} from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import type { OwnerAuthorization } from "../packages/community/owner-authorization.ts";

const profile: SubmissionProfile = {
  chainId: 6343,
  communityId: publicId(),
  postsContract: "0x1111111111111111111111111111111111111111",
  configurationRevision: 1,
  publisher: "0x2222222222222222222222222222222222222222",
  moderationSigner: "0x3333333333333333333333333333333333333333",
};
const audio = new TextEncoder().encode(
  "fixture MP3 bytes; no real media/moderation claim",
);
const input = {
  title: "Upload fixture",
  lyrics: "Chorus\nVerse\nChorus",
  language: "en",
  original: true,
  acceptedPolicy: "pirate-release/2026-08-29",
  audioSha256: sha256(audio),
  audioBytes: audio.length,
};
const request = (bytes = audio) =>
  new Request("https://community.example/api/uploads/fixture", {
    method: "PUT",
    headers: { "content-type": "audio/mpeg" },
    body: bytes,
  });
async function fixture() {
  const f = await communityRuntime(),
    authorId = publicId();
  const session: AccountSession = {
    session_hash: hashText("fixture-session"),
    account_id: "private-account",
    author_id: authorId,
    binding_id: "fixture-moss-binding",
    wallet: "0x4444444444444444444444444444444444444444",
    csrf_token: "fixture-csrf",
    expires_at: 999999,
  };
  await f.db.batch([
    f.db
      .prepare("INSERT INTO community_accounts VALUES(?,?,0)")
      .bind(session.account_id, authorId),
    f.db
      .prepare(
        `INSERT INTO creator_bindings VALUES(?,'https://wallet.example','fixture-credential','fixture-sui','fixture-dwallet','fixture-cap','fixture-share',?,'{}',1000)`,
      )
      .bind(session.account_id, "0x5555555555555555555555555555555555555555"),
  ]);
  return {
    ...f,
    session,
    reserve: (key = "fixture-idempotency-key-1") =>
      reserveSubmission(f.db, session, profile, input, key, 1000),
  };
}

test("concurrent reservations retain one post, creator authority and repeated-chorus identities", async () => {
  const f = await fixture();
  try {
    const rows = await Promise.all([f.reserve(), f.reserve(), f.reserve()]);
    assert.equal(new Set(rows.map((r) => r.submission_id)).size, 1);
    assert.equal(new Set(rows.map((r) => r.metadata_json)).size, 1);
    const lyrics = JSON.parse(rows[0]!.metadata_json).lyrics;
    assert.notEqual(lyrics.lines[0].lineId, lyrics.lines[2].lineId);
    await f.db
      .prepare(
        "UPDATE creator_bindings SET evm_address='changed',verified_at=0",
      )
      .run();
    const reopened = await reserveSubmission(
      f.db,
      { ...f.session, wallet: "0x6666666666666666666666666666666666666666" },
      profile,
      input,
      "fixture-idempotency-key-1",
      900000,
    );
    assert.equal(reopened.captured_wallet, f.session.wallet);
    assert.equal(
      JSON.parse(reopened.creator_json).evm_address,
      "0x5555555555555555555555555555555555555555",
    );
    await assert.rejects(
      reserveSubmission(
        f.db,
        f.session,
        profile,
        { ...input, title: "Changed" },
        "fixture-idempotency-key-1",
        1000,
      ),
      /idempotency_key_conflict/,
    );
    await assert.rejects(
      ownedSubmission(f.db, reopened.submission_id, "other-account"),
      /submission_not_found/,
    );
  } finally {
    await f.dispose();
  }
});

test("R2 checksum-validated upload seals once and retries never allocate another publication", async () => {
  const f = await fixture();
  try {
    const row = await f.reserve();
    await assert.rejects(
      sealSubmission(
        f.db,
        f.media,
        f.session,
        profile,
        row.submission_id,
        1001,
      ),
      /upload_not_complete/,
    );
    await uploadAudio(
      f.db,
      f.media,
      f.session.account_id,
      row.submission_id,
      request(),
      1001,
    );
    const [a, b] = await Promise.all([
      sealSubmission(
        f.db,
        f.media,
        f.session,
        profile,
        row.submission_id,
        1002,
      ),
      sealSubmission(
        f.db,
        f.media,
        f.session,
        profile,
        row.submission_id,
        1002,
      ),
    ]);
    assert.deepEqual(a, b);
    assert.equal(
      (await f.db
        .prepare("SELECT COUNT(*) AS n FROM publication_jobs")
        .first<{ n: number }>())!.n,
      1,
    );
    // Even a changed-body retry cannot overwrite an already sealed object.
    await uploadAudio(
      f.db,
      f.media,
      f.session.account_id,
      row.submission_id,
      request(new Uint8Array(audio.length)),
      1003,
    );
    const sealed = await ownedSubmission(
      f.db,
      row.submission_id,
      f.session.account_id,
    );
    assert.deepEqual(
      new Uint8Array(
        await (await f.media.get(sealed.object_key))!.arrayBuffer(),
      ),
      audio,
    );
    await assert.rejects(
      sealSubmission(
        f.db,
        f.media,
        f.session,
        { ...profile, configurationRevision: 2 },
        row.submission_id,
        1004,
      ),
      /submission_profile_changed/,
    );
  } finally {
    await f.dispose();
  }
});

test("the same Post sent again after every lost answer is one song and one job", async () => {
  const f = await fixture();
  try {
    // The whole Post, as the page repeats it: each request, with the same key.
    const post = async (now: number) => {
      const row = await reserveSubmission(f.db, f.session, profile, input, "one-post-one-key", now);
      await uploadAudio(f.db, f.media, f.session.account_id, row.submission_id, request(), now);
      return sealSubmission(f.db, f.media, f.session, profile, row.submission_id, now);
    };
    const first = await post(1001);
    for (const later of [1002, 1060, 4000]) assert.deepEqual(await post(later), first);
    for (const table of ["media_submissions", "publication_jobs"])
      assert.equal(await f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n"), 1, table);
  } finally {
    await f.dispose();
  }
});

test("wrong bytes, truncated bodies and cross-account uploads cannot be sealed", async () => {
  const f = await fixture();
  try {
    const row = await f.reserve();
    await assert.rejects(
      uploadAudio(
        f.db,
        f.media,
        "other-account",
        row.submission_id,
        request(),
        1001,
      ),
      /submission_not_found/,
    );
    await assert.rejects(
      uploadAudio(
        f.db,
        f.media,
        f.session.account_id,
        row.submission_id,
        request(audio.slice(1)),
        1001,
      ),
      /audio_length_mismatch/,
    );
    await assert.rejects(
      uploadAudio(
        f.db,
        f.media,
        f.session.account_id,
        row.submission_id,
        request(new Uint8Array(audio.length)),
        181002,
      ),
    );
    await assert.rejects(
      sealSubmission(
        f.db,
        f.media,
        f.session,
        profile,
        row.submission_id,
        181003,
      ),
      /upload_not_complete/,
    );
    await uploadAudio(
      f.db,
      f.media,
      f.session.account_id,
      row.submission_id,
      request(),
      362003,
    );
    await sealSubmission(
      f.db,
      f.media,
      f.session,
      profile,
      row.submission_id,
      362004,
    );
  } finally {
    await f.dispose();
  }
});

test("a lost R2 response is reconciled from the original object without uploading again", async () => {
  const f = await fixture();
  try {
    const row = await f.reserve(),
      originalPut = f.media.put.bind(f.media);
    const losingResponse = new Proxy(f.media, {
      get(target, key) {
        if (key === "put")
          return async (...args: Parameters<typeof originalPut>) => {
            await originalPut(...args);
            throw new Error("fixture response lost");
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      uploadAudio(
        f.db,
        losingResponse,
        f.session.account_id,
        row.submission_id,
        request(),
        1001,
      ),
      /fixture response lost/,
    );
    const before = await ownedSubmission(
      f.db,
      row.submission_id,
      f.session.account_id,
    );
    assert.equal(before.upload_state, "uploading");
    await uploadAudio(
      f.db,
      f.media,
      f.session.account_id,
      row.submission_id,
      request(new Uint8Array()),
      1002,
    );
    const after = await ownedSubmission(
      f.db,
      row.submission_id,
      f.session.account_id,
    );
    assert.equal(after.object_key, before.object_key);
    assert.equal(after.upload_state, "uploaded");
    await sealSubmission(
      f.db,
      f.media,
      f.session,
      profile,
      row.submission_id,
      1003,
    );
  } finally {
    await f.dispose();
  }
});

test("activation freshness and an atomic unfinished-upload cap gate new reservations", async () => {
  const f = await fixture();
  try {
    const rows = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        f.reserve(`fixture-idempotency-key-${i}`),
      ),
    );
    assert.equal(rows.filter((r) => r.status === "fulfilled").length, 5);
    await f.db.prepare("UPDATE creator_bindings SET verified_at=0").run();
    await assert.rejects(
      reserveSubmission(
        f.db,
        f.session,
        profile,
        input,
        "fixture-idempotency-new",
        400000,
      ),
      /creator_activation_verification_required/,
    );
  } finally {
    await f.dispose();
  }
});

// An owner's limit is on uploads started in the last day. A creator's has no time
// limit until old uploads are cleaned up.
for (const role of ["creator", "owner"] as const) {
  const behaviour =
    role === "owner"
      ? "five unfinished uploads refuse a sixth for a day, then allow five more"
      : "five unfinished uploads refuse a sixth, however old they are";
  test(`${role}: ${behaviour}`, async () => {
    const f = await fixture();
    const day = 24 * 60 * 60 * 1000,
      start = 10 * day;
    const authorization = {
      ownerWallet: f.session.wallet.toLowerCase(),
      policy: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
    } as OwnerAuthorization;
    const reserve = async (name: string, at: number) => {
      const key = `fixture-limit-key-${name}`;
      if (role === "owner")
        return reserveOwnerSubmission(
          f.db,
          f.session,
          profile,
          authorization,
          { ...input, acceptedPolicy: UNREGISTERED_OWNER_POLICY_VERSION, rating: "general" },
          key,
          at,
        );
      // A creator's activation has to be recent at the time of each reservation.
      await f.db.prepare("UPDATE creator_bindings SET verified_at=?").bind(at).run();
      return reserveSubmission(f.db, f.session, profile, input, key, at);
    };
    const reserved = async () =>
      (await f.db
        .prepare("SELECT COUNT(*) AS n FROM media_submissions WHERE upload_state='reserved'")
        .first<{ n: number }>())!.n;
    try {
      const old = [];
      for (let i = 0; i < 5; i++) old.push(await reserve(`old-${i}`, start));
      for (const at of [start + 1, start + day - 1])
        await assert.rejects(reserve(`early-${at}`, at), /unfinished_upload_limit/);
      // At the limit, a repeated request still finds its own upload.
      assert.equal(
        (await reserve("old-0", start + day - 1)).submission_id,
        old[0]!.submission_id,
      );

      const later = start + day;
      if (role === "owner") {
        // A day on, the first five no longer count, and the limit is still five.
        for (let i = 0; i < 5; i++) await reserve(`new-${i}`, later);
        await assert.rejects(reserve("new-5", later + 1), /unfinished_upload_limit/);
      } else {
        for (const at of [later, start + 30 * day])
          await assert.rejects(reserve(`late-${at}`, at), /unfinished_upload_limit/);
      }
      assert.equal(
        (await reserve("old-0", later + 1)).submission_id,
        old[0]!.submission_id,
      );
      assert.equal(await reserved(), role === "owner" ? 10 : 5);

      // An older unfinished upload resumes and seals as before.
      await uploadAudio(
        f.db,
        f.media,
        f.session.account_id,
        old[0]!.submission_id,
        request(),
        later + 2,
      );
      const sealed = await sealSubmission(
        f.db,
        f.media,
        f.session,
        profile,
        old[0]!.submission_id,
        later + 3,
        role === "owner" ? authorization : undefined,
      );
      assert.equal(sealed.postId, old[0]!.post_id);
    } finally {
      await f.dispose();
    }
  });
}

test("a delayed live R2 writer cannot replace the successor's sealed object", async () => {
  const f = await fixture();
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const firstEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    const row = await f.reserve(),
      put = f.media.put.bind(f.media);
    const delayed = new Proxy(f.media, {
      get(target, key) {
        if (key === "put")
          return async (...args: Parameters<typeof put>) => {
            entered();
            await waiting;
            return put(...args);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const first = uploadAudio(
      f.db,
      delayed,
      f.session.account_id,
      row.submission_id,
      request(),
      1001,
    );
    const firstOutcome = assert.rejects(first, /upload_lease_lost/);
    await firstEntered;
    const stale = await ownedSubmission(
      f.db,
      row.submission_id,
      f.session.account_id,
    );
    await uploadAudio(
      f.db,
      f.media,
      f.session.account_id,
      row.submission_id,
      request(),
      181002,
    );
    await sealSubmission(
      f.db,
      f.media,
      f.session,
      profile,
      row.submission_id,
      181003,
    );
    const sealed = await ownedSubmission(
      f.db,
      row.submission_id,
      f.session.account_id,
    );
    assert.notEqual(stale.object_key, sealed.object_key);
    release();
    await firstOutcome;
    const final = await ownedSubmission(
      f.db,
      row.submission_id,
      f.session.account_id,
    );
    assert.equal(final.object_key, sealed.object_key);
    assert.equal(final.upload_state, "sealed");
    assert.deepEqual(
      new Uint8Array(
        await (await f.media.get(final.object_key))!.arrayBuffer(),
      ),
      audio,
    );
  } finally {
    release();
    await f.dispose();
  }
});

test("a named retry of a committed cover returns the same stored version", async t => {
  const f = await fixture();
  t.after(() => f.dispose());
  const authorization = {
    ownerWallet: f.session.wallet.toLowerCase(),
    policy: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH },
  } as OwnerAuthorization;
  const row = await reserveOwnerSubmission(f.db, f.session, profile, authorization,
    { ...input, acceptedPolicy: UNREGISTERED_OWNER_POLICY_VERSION, rating: "general" },
    "fixture-cover-retry", 1000);
  const context = { communityId: profile.communityId, origin: "https://community.example" };
  const put = (expected: string | null = null) => {
    const req = new Request(context.origin + "/api/uploads/" + row.submission_id + "/artwork", {
      method: "PUT", body: Uint8Array.of(255, 216, 255, 224), headers: { "content-type": "image/jpeg" },
    });
    bindMemberAction(req, context, f.session);
    return saveSongArtwork(f.db, f.media, profile.communityId, f.session.account_id, row.submission_id, req, expected);
  };
  const keys = async () => (await f.media.list({ prefix: "song-artwork/" })).objects.map(o => o.key);
  const result = await put(), before = await keys();
  assert.equal(before.length, 1);
  assert.deepEqual(await put(), result);
  assert.deepEqual(await keys(), before);
  assert.ok(!("revision" in result));
  const revision = async () => JSON.parse((await ownedSubmission(f.db, row.submission_id,
    f.session.account_id)).metadata_json).draftChoices.revision as string;
  const current = await revision();
  await assert.rejects(put("initial"), { code: "song_choices_changed" });
  assert.deepEqual(await put(current), { ...result, revision: current });
  assert.deepEqual(await keys(), before);
  // A separately restored store may hold a truncated object under the right key.
  await f.media.put(before[0]!, Uint8Array.of(255, 216));
  const repaired = await put(current);
  assert.notEqual(repaired.revision, current);
  assert.equal(repaired.revision, await revision());
  const after = await keys();
  assert.equal(after.length, 1);
  assert.notEqual(after[0], before[0]);
  assert.deepEqual(new Uint8Array(await (await f.media.get(after[0]!))!.arrayBuffer()), Uint8Array.of(255, 216, 255, 224));
});

test("upload_in_progress reports remaining lease time as retryAfterMs and allows reclaim at expiry", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const row = await f.reserve("fixture-lease-retry-after");
  await f.db
    .prepare(
      "UPDATE media_submissions SET upload_state='uploading',upload_lease='interrupted',upload_lease_until=?,object_key=? WHERE submission_id=?",
    )
    .bind(181_000, `staging/${row.submission_id}/interrupted`, row.submission_id)
    .run();
  await assert.rejects(
    uploadAudio(f.db, f.media, f.session.account_id, row.submission_id, request(), 100_000),
    (error: unknown) => {
      assert.ok(error instanceof CommunityError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "upload_in_progress");
      assert.deepEqual(error.details, { retryAfterMs: 81_000 });
      return true;
    },
  );
  // Once the lease has expired, the next upload reclaims it and succeeds.
  const result = await uploadAudio(
    f.db,
    f.media,
    f.session.account_id,
    row.submission_id,
    request(),
    181_000,
  );
  assert.deepEqual(result, { uploaded: true });
});

test("finishUpload succeeds when another call already reconciled the same stored object", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const row = await f.reserve("fixture-idempotent-finish");
  let putDone!: () => void;
  const putFinished = new Promise<void>((resolve) => {
    putDone = resolve;
  });
  let releaseFirst!: () => void;
  const waitBeforeFinish = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const pausedMedia = new Proxy(f.media, {
    get(target, key) {
      if (key === "put") {
        return async (...args: Parameters<R2Bucket["put"]>) => {
          const saved = await target.put(...args);
          putDone();
          await waitBeforeFinish;
          return saved;
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const first = uploadAudio(
    f.db,
    pausedMedia,
    f.session.account_id,
    row.submission_id,
    request(),
    1_000,
  );
  await putFinished;
  // Second call reconciles the exact same R2 object via media.head before first enters finishUpload.
  const second = await uploadAudio(
    f.db,
    f.media,
    f.session.account_id,
    row.submission_id,
    request(),
    2_000,
  );
  assert.deepEqual(second, { uploaded: true });
  releaseFirst();
  assert.deepEqual(await first, { uploaded: true });
});
