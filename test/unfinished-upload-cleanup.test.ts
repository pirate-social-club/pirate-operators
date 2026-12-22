import test from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "viem";
import { communityRuntime } from "./community-runtime.ts";
import type { AccountSession } from "../packages/community/accounts.ts";
import { hashText, publicId } from "../packages/community/common.ts";
import {
  ownedSubmission,
  reserveSubmission,
  sealSubmission,
  type SubmissionProfile,
} from "../packages/community/submissions.ts";
import { artworkKey, chooseArtwork } from "../packages/community/song-artwork-version.ts";
import { reserveStem, uploadStem } from "../packages/community/stems.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import { communityScheduled, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { firstSong } from "../services/first-song-profile.ts";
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

check("a cover or stem that arrives during the sweep is removed by the next one", async (f) => {
  for (const late of ["cover", "stem"] as const) {
    const row = await f.full(late);
    const media = bucket(f.media, {
      async delete(keys: string | string[]) {
        await f.media.delete(keys);
        if (![keys].flat()[0]!.startsWith("song-artwork/")) return;
        if (late === "stem") {
          await f.db
            .prepare("INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,created_at) VALUES(?,'vocals','x',1,'reserved',?)")
            .bind(row.submission_id, DUE)
            .run();
          return;
        }
        const cover = { sha256: sha256(audio), version: crypto.randomUUID() };
        await f.media.put(artworkKey(communityId, row.post_id, cover), audio);
        assert.ok((await chooseArtwork(f.db, f.account, row.submission_id, cover)).accepted);
      },
    });
    assert.deepEqual(await f.sweep(DUE, media), { removed: 0, files: 4 });
    assert.equal((await f.sweep()).removed, 1);
    assert.deepEqual(await f.left(), { uploads: 0, stems: 0, files: 0 });
  }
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
