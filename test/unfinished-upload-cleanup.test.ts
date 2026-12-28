import test from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "viem";
import { communityRuntime } from "./community-runtime.ts";
import type { AccountSession } from "../packages/community/accounts.ts";
import { hashText, publicId } from "../packages/community/common.ts";
import {
  ownedSubmission,
  reserveOwnerSubmission,
  reserveSubmission,
  sealSubmission,
  type SubmissionProfile,
} from "../packages/community/submissions.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { removeSongArtwork, saveSongArtwork } from "../packages/community/song-artwork.ts";
import { artworkKey, chooseArtwork } from "../packages/community/song-artwork-version.ts";
import { reserveStem, uploadStem } from "../packages/community/stems.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import { communityScheduled, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { saveUploadArtist, songChange } from "../services/song-changes.ts";
import { cleanupUnfinishedUploads } from "../services/unfinished-upload-cleanup.ts";

const HOUR = 3_600_000,
  DAY = 24 * HOUR,
  START = 100 * DAY,
  DUE = START + 7 * DAY;
const communityId = firstSong.directoryProfile.communityId;
const profile: SubmissionProfile = {
  chainId: 6343,
  communityId,
  postsContract: "0x1111111111111111111111111111111111111111",
  configurationRevision: 1,
  publisher: "0x2222222222222222222222222222222222222222",
  moderationSigner: "0x3333333333333333333333333333333333333333",
};
const audio = new TextEncoder().encode("fixture MP3 bytes");
const input = {
  title: "Upload fixture",
  lyrics: "Chorus",
  language: "en",
  original: true,
  acceptedPolicy: "pirate-release/2026-08-29",
  audioSha256: sha256(audio),
  audioBytes: audio.length,
};
const request = () =>
  new Request("https://community.example/", {
    method: "PUT",
    headers: { "content-type": "audio/mpeg" },
    body: audio,
  });

async function fixture() {
  const f = await communityRuntime();
  const session: AccountSession = {
    session_hash: hashText("fixture-session"),
    account_id: "private-account",
    author_id: publicId(),
    binding_id: "fixture-moss-binding",
    wallet: "0x4444444444444444444444444444444444444444",
    csrf_token: "fixture-csrf",
    expires_at: 999999,
  };
  const { db, media } = f;
  await db.batch([
    db.prepare("INSERT INTO community_accounts VALUES(?,?,0)").bind(session.account_id, session.author_id),
    db
      .prepare(
        "INSERT INTO creator_bindings VALUES(?,'https://wallet.example','fixture-credential','fixture-sui','fixture-dwallet','fixture-cap','fixture-share',?,'{}',?)",
      )
      .bind(session.account_id, "0x5555555555555555555555555555555555555555", START),
  ]);
  const account = session.account_id;
  const reserve = async (name = "first", at = START) => {
    await db.prepare("UPDATE creator_bindings SET verified_at=?").bind(at).run();
    return reserveSubmission(db, session, profile, input, `fixture-cleanup-${name}`, at);
  };
  const upload = (id: string, at: number) => uploadAudio(db, media, account, id, request(), at);
  return {
    ...f,
    session,
    account,
    reserve,
    upload,
    /** An uploaded song with a stem, a cover and a file left by an earlier attempt. */
    async full(name = "first", at = START) {
      const row = await reserve(name, at),
        id = row.submission_id;
      await upload(id, at);
      const cover = { sha256: sha256(audio), version: crypto.randomUUID() };
      await media.put(artworkKey(communityId, row.post_id, cover), audio);
      await chooseArtwork(db, account, id, cover);
      await media.put(`staging/${id}/earlier-attempt`, audio);
      await media.put(`stems/${id}/vocals/lease`, audio);
      await db
        .prepare(
          "INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,object_key,object_etag,duration_ms,created_at,sealed_at) VALUES(?,'vocals',?,?,'sealed',?,'etag',1000,?,?)",
        )
        .bind(id, sha256(audio), audio.length, `stems/${id}/vocals/lease`, at, at)
        .run();
      return row;
    },
    seal: (id: string, at: number) => sealSubmission(db, media, session, profile, id, at),
    sweep: (at = DUE, bucket: R2Bucket = media) => cleanupUnfinishedUploads(db, bucket, communityId, () => at),
    async left() {
      const count = async (table: string) =>
        (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n"))!;
      return {
        uploads: await count("media_submissions"),
        stems: await count("media_stems"),
        files: (await media.list()).objects.length,
      };
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const check = (name: string, run: (f: Fixture) => Promise<void>) =>
  test(name, async () => {
    const f = await fixture();
    try {
      await run(f);
    } finally {
      await f.dispose();
    }
  });
/** The real bucket with some calls replaced. */
const bucket = (media: R2Bucket, change: Partial<R2Bucket>) =>
  new Proxy(media, {
    get(target, name) {
      const value = Reflect.get(change, name) ?? Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
const outage = (media: R2Bucket) =>
  bucket(media, {
    delete: async () => {
      throw new Error("storage_outage");
    },
  });

check("after seven days the upload goes with every file of it, and nothing else", async (f) => {
  const row = await f.full();
  const others = ["staging/other/file", `song-artwork/${communityId}/${publicId()}/cover`, "songs/kept"];
  for (const key of others) await f.media.put(key, audio);
  assert.deepEqual(await f.sweep(DUE - 1), { removed: 0, files: 0 });
  assert.equal((await ownedSubmission(f.db, row.submission_id, f.account)).upload_state, "uploaded");
  assert.deepEqual(await f.sweep(), { removed: 1, files: 4 });
  assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 3 });
  for (const key of others) assert.ok(await f.media.head(key));
  await assert.rejects(ownedSubmission(f.db, row.submission_id, f.account), /submission_not_found/);
  // The same request then starts a new upload.
  const again = await f.reserve("first", DUE);
  assert.notEqual(again.submission_id, row.submission_id);
  assert.notEqual(again.post_id, row.post_id);
});

check("five old uploads free the member's limit", async (f) => {
  for (let i = 0; i < 5; i++) await f.reserve(`old-${i}`);
  await assert.rejects(f.reserve("sixth", DUE), /unfinished_upload_limit/);
  assert.deepEqual(await f.sweep(), { removed: 5, files: 0 });
  await f.reserve("sixth", DUE);
});

check("an upload still resumes and seals on its last day, and a sealed song is never touched", async (f) => {
  const row = await f.reserve();
  await f.upload(row.submission_id, DUE - 2);
  await f.seal(row.submission_id, DUE - 1);
  assert.deepEqual(await f.sweep(DUE + 365 * DAY), { removed: 0, files: 0 });
  assert.deepEqual(await f.left(), { uploads: 1, stems: 0, files: 1 });
  // A job alone also protects it, whatever its state says.
  await f.db.prepare("UPDATE media_submissions SET upload_state='uploaded'").run();
  assert.deepEqual(await f.sweep(DUE + 365 * DAY), { removed: 0, files: 0 });
});

check("an upload somebody is working on is left alone", async (f) => {
  const { submission_id: id } = await f.full();
  const set = (sql: string, ...values: number[]) => f.db.prepare(sql).bind(...values).run();
  const kept = async (at = DUE) => assert.deepEqual(await f.sweep(at), { removed: 0, files: 0 });
  await set("UPDATE media_submissions SET upload_state='uploading',upload_lease='live',upload_lease_until=?", DUE + 1);
  await kept();
  await set("UPDATE media_submissions SET upload_lease_until=0");
  await set("UPDATE media_stems SET lease_until=?", DUE + 1);
  await kept();
  await set("UPDATE media_stems SET lease_until=0,sealed_at=?", DUE - DAY + 1);
  await kept();
  await set("UPDATE media_stems SET sealed_at=NULL,created_at=?", DUE - DAY + 1);
  await kept();
  assert.equal((await f.sweep(DUE + 1)).removed, 1);
  await assert.rejects(ownedSubmission(f.db, id, f.account), /submission_not_found/);
});

check("an uploader cannot bring back a row in the middle of a sweep", async (f) => {
  const { submission_id: id } = await f.full();
  // An answer was lost: the row still says uploading and its finished file is there.
  await f.db.prepare("UPDATE media_submissions SET upload_state='uploading',upload_lease='lost',upload_lease_until=1").run();
  let tried = 0;
  const media = bucket(f.media, {
    async delete(keys: string | string[]) {
      if (!tried++) {
        const row = await ownedSubmission(f.db, id, f.account);
        assert.ok((await f.media.list({ prefix: `staging/${id}/` })).objects.length);
        assert.equal(await f.media.head(row.object_key), null);
        await assert.rejects(f.upload(id, DUE), /upload_in_progress/);
        await assert.rejects(f.seal(id, DUE), /upload_not_complete/);
        await assert.rejects(
          reserveStem(f.db, f.account, id, "vocals", { sha256: sha256(audio), byteLength: audio.length }, DUE),
          /master_upload_required/,
        );
        await assert.rejects(uploadStem(f.db, f.media, f.account, id, "vocals", request(), DUE), /stem_reservation_required/);
      }
      return f.media.delete(keys);
    },
  });
  assert.deepEqual(await f.sweep(DUE, media), { removed: 1, files: 4 });
  assert.equal(tried, 3);
  assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 0 });
});

check("after a failed sweep only the next sweep can continue, however late", async (f) => {
  const { submission_id: id } = await f.full();
  await assert.rejects(f.sweep(DUE, outage(f.media)), /storage_outage/);
  // No stem row is left that would name a file already deleted.
  assert.deepEqual(await f.left(), { uploads: 1, stems: 0, files: 4 });
  for (const at of [DUE + 1, DUE + 400 * DAY]) {
    await assert.rejects(f.upload(id, at), /upload_in_progress/);
    await assert.rejects(f.seal(id, at), /upload_not_complete/);
  }
  assert.deepEqual(await f.sweep(DUE + 1), { removed: 1, files: 4 });
  assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 0 });
});

const picture = (tag: number) => new Request(request().url, {
  method: "PUT", headers: { "content-type": "image/jpeg" }, body: Uint8Array.of(255, 216, 255, tag),
});

async function ownerDraft(f: Fixture, name: string, at = START) {
  const authorization = {
    schema: "pirate.owner-publishing-authorization/1", communityId,
    ownerWallet: f.session.wallet.toLowerCase(), validFrom: 1, expiresAt: DUE + DAY,
    policy: { version: UNREGISTERED_OWNER_POLICY_VERSION, sha256: UNREGISTERED_OWNER_POLICY_HASH },
  } as const;
  const { submission_id: id, post_id: post } = await reserveOwnerSubmission(
    f.db, f.session, profile, authorization,
    { ...input, acceptedPolicy: UNREGISTERED_OWNER_POLICY_VERSION, rating: "general" },
    `fixture-cleanup-owner-${name}`, at,
  );
  const prefix = `song-artwork/${communityId}/${post}/`;
  return {
    id, post, prefix,
    keys: async () => (await f.media.list({ prefix })).objects.map(o => o.key),
    seal: () => sealSubmission(f.db, f.media, f.session, profile, id, DUE, authorization),
    save: (tag: number, expected: string | null = null, media = f.media, db = f.db) =>
      saveSongArtwork(db, media, communityId, f.account, id, picture(tag), expected),
  };
}

check("a rejected replacement survives a failed delete only until recovery, even after the row is gone", async (f) => {
  const draft = await ownerDraft(f, "late"), other = await ownerDraft(f, "kept", START + DAY);
  await f.upload(draft.id, START);
  const { revision } = await draft.save(1, "initial");
  assert.ok(revision);
  const original = await draft.keys();
  assert.equal(original.length, 1);
  await other.save(3);
  const kept = await other.keys();
  assert.equal(kept.length, 1);

  // Open the real writer first. Hold its put until the sweep has read the
  // final page, then hold that page until the compensation has failed.
  const entered = Promise.withResolvers<void>(), listed = Promise.withResolvers<void>();
  let fresh = "";
  const writer = new Proxy(f.media, {
    get(target, name) {
      if (name === "put") return async (key: string, bytes: Uint8Array<ArrayBuffer>, options: R2PutOptions) => {
        fresh = key;
        entered.resolve();
        await listed.promise;
        return target.put(key, bytes, options);
      };
      if (name === "delete") return async (key: string | string[]) => {
        assert.equal(key, fresh);
        assert.ok(!original.includes(fresh));
        assert.ok(await target.head(fresh));
        throw new Error("compensation_failed");
      };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const refused = assert.rejects(draft.save(2, revision, writer), /compensation_failed/);
  await Promise.race([entered.promise, refused]);
  const sweeping = bucket(f.media, {
    async list(options?: R2ListOptions) {
      const page = await f.media.list(options);
      if (options?.prefix === draft.prefix) {
        assert.equal(page.truncated, false);
        assert.deepEqual(page.objects.map(o => o.key), original);
        const before = await ownedSubmission(f.db, draft.id, f.account);
        listed.resolve();
        await refused;
        assert.deepEqual(await ownedSubmission(f.db, draft.id, f.account), before);
      }
      return page;
    },
  });
  try {
    assert.deepEqual(await f.sweep(DUE, sweeping), { removed: 1, files: 2 });
  } finally {
    listed.resolve();
    await refused;
  }
  await assert.rejects(ownedSubmission(f.db, draft.id, f.account), /submission_not_found/);
  assert.deepEqual(await draft.keys(), [fresh]);
  assert.deepEqual(await f.sweep(DUE + 1), { removed: 0, files: 1 });
  assert.deepEqual(await draft.keys(), []);
  assert.deepEqual(await other.keys(), kept);
  assert.deepEqual(await f.sweep(DUE + 2), { removed: 0, files: 0 });
});

check("a lost choice reply and a seal during a replacement preserve only the sealed version", async (f) => {
  const draft = await ownerDraft(f, "sealed", START + DAY);
  await f.upload(draft.id, START + DAY);
  const interrupted = (committed: boolean) => new Proxy(f.db, {
    get(target, name) {
      if (name === "batch") return async (statements: D1PreparedStatement[]) => {
        if (committed) await target.batch(statements);
        else {
          // The second put landed. Its selection can still win.
          assert.equal((await draft.keys()).length, 2);
          assert.deepEqual(await f.sweep(DUE), { removed: 0, files: 0 });
          assert.equal((await draft.keys()).length, 2);
          await draft.seal();
        }
        throw new Error("interrupted");
      };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(draft.save(1, "initial", f.media, interrupted(true)), /interrupted/);
  const selected = await draft.keys();
  assert.equal(selected.length, 1);
  const row = await ownedSubmission(f.db, draft.id, f.account);
  const revision = JSON.parse(row.metadata_json).draftChoices.revision;
  assert.equal((await draft.save(1, revision)).revision, revision);
  assert.deepEqual(await draft.keys(), selected);
  await assert.rejects(draft.save(2, revision, f.media, interrupted(false)), /interrupted/);
  await assert.rejects(f.sweep(DUE + DAY, outage(f.media)), /storage_outage/);
  assert.deepEqual(await f.sweep(DUE + DAY), { removed: 0, files: 1 });
  assert.deepEqual(await draft.keys(), selected);
  assert.ok(await f.media.head(row.object_key));
});

check("a put with a lost reply is found past the first page across overlapping sweeps", async (f) => {
  const draft = await ownerDraft(f, "lost-put");
  await f.upload(draft.id, START);
  await draft.save(1);
  const selected = await draft.keys();
  assert.equal(selected.length, 1);
  const lost = new Proxy(f.media, {
    get(target, name) {
      if (name === "put") return async (key: string, bytes: Uint8Array<ArrayBuffer>, options: R2PutOptions) => {
        await target.put(key, bytes, options);
        throw new Error("put_reply_lost");
      };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(draft.save(2, null, lost), /put_reply_lost/);
  assert.equal((await draft.keys()).length, 2);
  await draft.seal();
  const prefix = `song-artwork/${communityId}/`, unrelated = prefix + "0";
  await f.media.put(unrelated, audio);
  let overlap = true, recovered = 0;
  const visited: string[] = [];
  const small = bucket(f.media, {
    async list(options?: R2ListOptions) {
      const page = await f.media.list({ ...options, limit: 1 });
      if (options?.prefix === prefix && page.objects.length) visited.push(page.objects[0]!.key);
      if (overlap && options?.prefix === prefix) {
        overlap = false;
        assert.deepEqual(page.objects.map(o => o.key), [unrelated]);
        assert.deepEqual(await f.sweep(DUE, small), { removed: 0, files: 0 });
        recovered += (await f.sweep(DUE, small)).files;
      }
      return page;
    },
  });
  assert.deepEqual(await f.sweep(DUE, small), { removed: 0, files: 0 });
  assert.equal(overlap, false);
  recovered += (await f.sweep(DUE, small)).files;
  assert.equal(recovered, 1);
  assert.equal(new Set(visited).size, 3);
  assert.deepEqual(await draft.keys(), selected);
  assert.ok(await f.media.head(unrelated));
});

for (const edit of ["replace", "remove", "retry", "artist"] as const) {
  check(`cleanup wins a race with a draft edit (${edit})`, async (f) => {
    const { id, post } = await ownerDraft(f, "race");
    // A failed audio request leaves a real upload lease. Editing still works.
    await assert.rejects(uploadAudio(f.db, f.media, f.account, id, picture(1), START), /mp3_required/);
    const first = await saveSongArtwork(f.db, f.media, communityId, f.account, id, picture(1), "initial");
    assert.ok(first.revision);
    const { revision } = await saveUploadArtist(f.db, communityId, f.account, id, { artist: "Original" }, first.revision);
    assert.ok(revision);
    await f.upload(id, START + HOUR);
    const read = () => ownedSubmission(f.db, id, f.account);
    const files = async () => (await f.media.list()).objects.map(o => o.key).sort();
    const original = await files();
    assert.equal(original.length, 2);

    // Let the real sweep take ownership after the edit's read. Stop it at
    // its first file deletion so neither the old file nor the row has gone.
    let taken: Awaited<ReturnType<typeof read>> | undefined;
    const take = async () => {
      await assert.rejects(f.sweep(DUE, outage(f.media)), /storage_outage/);
      taken = await read();
    };
    const db = new Proxy(f.db, {
      get(target, key) {
        if (key === "batch") return async (statements: D1PreparedStatement[]) => {
          if (edit === "replace") assert.equal((await files()).length, 3);
          await take();
          return target.batch(statements);
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const staleHead = bucket(f.media, {
      async head(key: string) {
        const head = await f.media.head(key);
        assert.ok(head);
        await take();
        return head;
      },
    });
    const attempt = () => {
      switch (edit) {
        case "replace": return saveSongArtwork(db, f.media, communityId, f.account, id, picture(2), revision);
        case "remove": return removeSongArtwork(db, f.media, communityId, f.account, id, revision);
        case "retry": return saveSongArtwork(f.db, staleHead, communityId, f.account, id, picture(1), revision);
        case "artist": return saveUploadArtist(db, communityId, f.account, id, { artist: "Late" }, revision);
      }
    };
    await assert.rejects(attempt(), { status: 409, code: "song_choices_changed" });
    assert.ok(taken);
    await assert.rejects(removeSongArtwork(f.db, f.media, communityId, f.account, id), { status: 409 });
    await assert.rejects(saveUploadArtist(f.db, communityId, f.account, id, { artist: "" }), { status: 409 });
    assert.deepEqual(await read(), taken);
    assert.deepEqual(await files(), original);
    assert.deepEqual(await songChange(f.db, communityId, post), { artist: "Original" });
    assert.deepEqual(await f.sweep(), { removed: 1, files: 2 });
    assert.deepEqual(await songChange(f.db, communityId, post), {});
    assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 0 });
  });
}

check("a stem that arrives during the sweep is removed by the next one", async (f) => {
  const row = await f.full("stem");
  const media = bucket(f.media, {
    async delete(keys: string | string[]) {
      await f.media.delete(keys);
      if (![keys].flat()[0]!.startsWith("song-artwork/")) return;
      await f.db
        .prepare("INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,created_at) VALUES(?,'vocals','x',1,'reserved',?)")
        .bind(row.submission_id, DUE)
        .run();
    },
  });
  assert.deepEqual(await f.sweep(DUE, media), { removed: 0, files: 4 });
  assert.equal((await f.sweep()).removed, 1);
  assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 0 });
});

check("a row taken by a later sweep is not deleted by the earlier one", async (f) => {
  await f.full();
  let second = false;
  const media = bucket(f.media, {
    async delete(keys: string | string[]) {
      if (!second) {
        second = true;
        await assert.rejects(f.sweep(DUE, outage(f.media)), /storage_outage/);
      }
      return f.media.delete(keys);
    },
  });
  assert.equal((await f.sweep(DUE, media)).removed, 0);
  assert.equal((await f.sweep()).removed, 1);
});

check("one sweep takes a few, and rows that keep failing do not hold up the rest", async (f) => {
  const all = [];
  for (let i = 0; i < 12; i++) {
    all.push((await f.full(`n-${i}`, START + i)).submission_id);
    // Five to an account: the limit is not under test here.
    if (i % 5 !== 4) continue;
    await f.db.batch([
      f.db.prepare("INSERT INTO community_accounts VALUES(?,?,0)").bind(`other-${i}`, publicId()),
      f.db.prepare("UPDATE media_submissions SET account_id=? WHERE account_id=?").bind(`other-${i}`, f.account),
    ]);
  }
  const broken = new Set(all.slice(0, 5));
  const media = bucket(f.media, {
    async list(options?: R2ListOptions) {
      if (broken.has(options!.prefix!.split("/")[1]!)) throw new Error("storage_outage");
      return f.media.list(options);
    },
  });
  await assert.rejects(f.sweep(DUE + DAY, media), AggregateError);
  assert.equal((await f.left()).uploads, 12);
  assert.equal((await f.sweep(DUE + DAY, media)).removed, 5);
  await assert.rejects(f.sweep(DUE + DAY, media));
  assert.equal((await f.left()).uploads, 5);
  assert.equal((await f.sweep(DUE + DAY)).removed, 5);
});

check("the scheduler runs it, and its failure is reported", async (f) => {
  await f.full();
  const env = (MEDIA: R2Bucket) =>
    ({ DB: f.db, MEDIA, JOBS: { send: async () => undefined }, COMMUNITY_NAME: "Cleanup fixture" }) as unknown as CommunityEnv;
  const ports = { deployment: firstSong, now: () => DUE } as unknown as CommunityDependencies;
  await assert.rejects(communityScheduled(env(outage(f.media)), ports), /storage_outage|community_scheduled_failed/);
  assert.equal((await f.left()).uploads, 1);
  await communityScheduled(env(f.media), ports);
  assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 0 });
});
