/** Copies what only this server holds while the site runs: its databases, keys,
 * records and media. The bytes go straight into the encrypted stream. Only the
 * databases first need room on the disk, for one copy each. Media goes first, then
 * all databases as they are at one moment, then the few media files since. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import type { Writable } from "node:stream";
import { backup, DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { copiedPageProblems } from "./community-return-names.ts";
import { PAGE_ARCHIVE, PAGE_RECORD, primaryFolder, type policyFiles, AGENT, APPROVED_INPUTS, postingRole, databaseBytes, NEEDED_TO_POST, NOT_OURS, notOurs, DATABASES, FILES, leftOutReason, NEEDED_KEYS, NEEDED_RECORDS, RENEWED, type CopyRoot } from "./community-copy-files.ts";
import { AUTHORITY, authorityWhole, BACKEND, damagedTogether, COMPLETED, copiedPredecessor, PRACTICE_FILES, PRACTICE_RESTART, ENS_ADMISSION, IDENTITIES, installationProblems, ISSUER_PUBLIC, READ_ALONE, reads, TOGETHER, type CopiedInstallation, type CopiedSite } from "./community-copy-checks.ts";
import { agrees, measureBlob, missingStemRows, playable, replayEvent, type AcceptedMedia, type CopiedBlob, type IndexedBlob, type Replay } from "./community-copy-media.ts";
import { TelegramCopy, TELEGRAM_STATE } from "./community-copy-telegram.ts";
import { PIN_JOURNAL, publishedPinReport } from "./community-copy-video.ts";
import { isPrimaryApprovalFile, PRIMARY_APPROVAL_MAX_BYTES, primaryApprovalProblems } from "./community-copy-primary-approval.ts";
import { copyWriter, databaseWhole, REPORT } from "./community-copy-format.ts";
import { sqliteD1 } from "./d1-sqlite.ts";
import { madeByRelease, readReturnedPlan, type ReturnMigrationPlan } from "./community-return-plan.ts";
import { returnedJournal } from "./community-return-files.ts";
import { hash, privateDirectory } from "./backend-state.ts";
import { web2HostIssuerPublic } from "./web2-host-issuer.ts";
import { verifiedPrimaryIdentity } from "./shared-ingress.ts";
import { accountAddress, certificateFits, type HostIdentities } from "./web2-host-keys.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal, web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import { copyNeeds } from "../../packages/community-media/room.ts";
import type { MediaRecord } from "../../packages/community-media/contracts.ts";
import { mayRetry, PUBLIC_RETENTION_MS } from "../../packages/community-media/validation.ts";
import { requiredLiveRecords } from "./community-copy-live.ts";
import { setupForOrder, type StoredLiveSetup } from "../../services/community-live-setup.ts";
import { readFilesystemSpace, type ReadFilesystemSpace } from "./web2-upgrade-space.ts";

const WORK = /^copy-work-(\d+)$/;
const OBJECTS = "data/objects", STEPS = "setup/steps.json";
/** Holds readable databases while a copy runs. Its name tells whose it is. */
export const copyWork = () => `copy-work-${process.pid}`;
const ROUNDS = 20;
/** So few new media files are opened at the moment itself and sent after it. */
const FEW = 64;
/** A file's bytes are there before its row and go after it. So one that is absent in
 * so many rounds, and still named, is lost on the server and not just removed. */
const LOST = 3;
const CUT = 64 * 1024 ** 2;
/** So many rows of each list are in the answer. */
const ANSWERED = 200;

export class CopyRefused extends Error {
  readonly detail: Record<string, unknown>;
  constructor(code: string, detail: Record<string, unknown> = {}) { super(code); this.detail = detail; }
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const size = (path: string) => lstat(path).then(row => row.size, error => { if (absent(error)) return 0; throw error; });

/** On a disk with `discard`, deleting a large file at once can stall the site's
 * writes. So each file gets shorter in steps before it goes. */
async function removeSlowly(path: string) {
  try {
    const file = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW);
    try {
      for (let left = (await file.stat()).size; left > CUT;) {
        left -= CUT;
        await file.truncate(left);
        await file.sync();
        await pause(50);
      }
    } finally { await file.close(); }
  } catch (error) { if (!absent(error)) throw error; }
  await rm(path, { force: true });
}
export async function removeCopyWork(folder: string) {
  const names = await readdir(folder, { withFileTypes: true }).catch(error => { if (absent(error)) return []; throw error; });
  for (const entry of names) if (entry.isFile()) await removeSlowly(join(folder, entry.name));
  // SQLite can still be writing here when a signal ends the copy.
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
}

/** Removes readable databases that a killed copy left. The site calls it at each
 * start, also after a power cut. A copy can run at that time, so the folder of a
 * process that is still a copy stays. */
export async function clearCopyWork(state: string) {
  for (const name of await readdir(state)) {
    const pid = WORK.exec(name)?.[1];
    if (!pid) continue;
    const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (!command.includes("community-copy")) await removeCopyWork(join(state, name));
  }
}

/** Opens every database, then starts a read transaction on each in one go. What
 * is copied from them afterwards is what they held at this one moment, whatever
 * the site writes meanwhile. Only a store without WAL is not held, because that
 * would block its writers; its own copy is still whole. */
function holdMoment(rows: { path: string; name: string }[]) {
  const held: { name: string; db: DatabaseSync }[] = [];
  const release = () => { for (const { db } of held.splice(0)) db.close(); };
  try {
    for (const { path, name } of rows) held.push({ name, db: new DatabaseSync(path, { readOnly: true, timeout: 10_000 }) });
    const wal = held.filter(({ db }) => (db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string }).journal_mode === "wal");
    for (const { db } of wal) db.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
  } catch (error) { release(); throw error; }
  return { held, release };
}

/** SQLite's own online backup, in one step, so none of the site's transactions is
 * copied in part. */
const snapshotDatabase = (from: DatabaseSync, target: string) => backup(from, target, { rate: 0x7fff_ffff });

/** The full check that `open` makes too, so that a copy which is called good also
 * opens. It takes longer than the backup, so the site's stores are free by then. */
function finishSnapshot(name: string, target: string, index: Set<string>) {
  if (!databaseWhole(target)) throw new CopyRefused("copy_database_damaged", { path: name });
  const db = new DatabaseSync(target);
  try {
    // One file, without a log beside it.
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON; BEGIN");
    // As for the backup of an upgrade: only the application's database has both.
    const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
    const application = has("native_application_original") && has("application_identity");
    const live = application ? requiredLiveRecords(db, has, index) : undefined;
    // Preserve only link evidence. Nobody stays signed in on a new server.
    for (const table of ["community_sessions", "login_challenges"]) if (has(table)) db.exec(`DELETE FROM ${table}`);
    db.exec("COMMIT");
    return live;
  } finally { db.close(); }
}

/** What must be in the store at `now`, by the rows that name it. The site removes
 * unfinished uploads, old videos and old recordings, and keeps the rows of some of
 * them. It marks an old video once the owner's storage has confirmed that it has it. It removes the original of a video while it posts it, before the row says so. */
const STORED: [tables: string[], query: string][] = [
  [["media_submissions"], "SELECT object_key AS key, object_key AS object, 'audio' AS kind, audio_bytes, object_etag, audio_sha256 AS sha256 FROM media_submissions WHERE upload_state IN ('uploaded','sealed')"],
  [["media_stems"], `SELECT object_key AS key, object_key AS object, 'Karaoke stem' AS kind,
    byte_length, object_etag, sha256, duration_ms FROM media_stems WHERE state='sealed'`],
  [["publication_jobs", "media_submissions"], `SELECT key, key AS object, 'song cover' AS kind, sha256 FROM (
    SELECT json_extract(j.authority_json,'$.artwork.sha256') AS sha256,
      'song-artwork/'||json_extract(j.authority_json,'$.communityId')||'/'||s.post_id||'/'||json_extract(j.authority_json,'$.artwork.version') AS key
    FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id
    WHERE s.upload_state='sealed' AND json_extract(j.authority_json,'$.artwork') IS NOT NULL)`],
  [["community_profiles"], `SELECT 'profile-media/'||community_id||ref AS key, 'profile-media/'||community_id||ref AS object, 'profile image' AS kind, ref FROM (
    SELECT community_id, avatar_ref AS ref FROM community_profiles WHERE avatar_ref LIKE '/api/public/authors/%'
    UNION ALL
    SELECT community_id, cover_ref AS ref FROM community_profiles WHERE cover_ref LIKE '/api/public/authors/%')`],
  [["community_media"], `SELECT key, key AS object, kind, bytes, sha256 FROM (
    SELECT CASE WHEN state IN ('queued','processing') THEN 'video source' ELSE 'rendered video' END AS kind,
      json_extract(body,CASE WHEN state IN ('queued','processing') THEN '$.sourceKey' ELSE '$.renditionKey' END) AS key,
      json_extract(body,CASE WHEN state IN ('queued','processing') THEN '$.sourceBytes' ELSE '$.rendition.bytes' END) AS bytes,
      json_extract(body,CASE WHEN state IN ('queued','processing') THEN '$.recordingSha256' ELSE '$.rendition.sha256' END) AS sha256
    FROM community_media WHERE state IN ('queued','processing','publishing') OR state='ready' AND expires_at>:now AND
      (purpose='private-review' OR ready_at>:now-${PUBLIC_RETENTION_MS} OR json_extract(body,'$.danceIntent')='new_choreography' OR
        json_extract(body,'$.renditionTrimmed') IS NULL))`],
  // One broadcast has thousands of files, so the answer names it once.
  [["live_broadcasts", "live_swarm_publication_events"], `SELECT folder||'/swarm-version/'||printf('%08d',sequence)||'/'||path AS key,
    folder AS object, 'Live' AS kind, path, part, status, byte_length, ingest_sha256 AS sha256, closed,
    sequence, reference, feed_index, payload_sha256, community_id, broadcast_id FROM (
    SELECT 'live/'||community_id||'/broadcast/'||broadcast_id AS folder, sequence, path, kind AS part, status, byte_length, ingest_sha256,
      reference, feed_index, payload_sha256, community_id, broadcast_id,
      admission_state='ended' AND NOT coalesce(json_extract(broadcast_json,'$.replayPending'),0) AS closed
    FROM live_broadcasts LEFT JOIN live_swarm_publication_events USING(community_id,broadcast_id)
    WHERE admission_state IN ('live','ended') AND json_extract(broadcast_json,'$.replayUntilMs')>:now AND
      json_extract(broadcast_json,'$.replayLostAtMs') IS NULL AND
      (sequence IS NOT NULL OR json_extract(broadcast_json,'$.mediaTransport') IS NOT 'local-service'))
    ORDER BY folder, sequence DESC`],
];

type Account = keyof HostIdentities["addresses"];
/** Setup makes these keys once and checks them so again when a copy comes back: the
 * length, and that an account's key gives the address that the identities name. */
const KEYS = new Map<string, { length: number; account?: Account }>([
  ...["channel", "media", "speech"].map(name => [`keys/roles/${name}.bin`, { length: 32 }] as const),
  ["keys/roles/publisher.bin", { length: 32, account: "publisher" }], ["state/inputs/readback.key", { length: 64 }],
  ...(["publisher", "operator", "live-feed"] as const).map(account => [`state/inputs/${account}.hex`, { length: 66, account }] as const),
]);
function keyWhole(name: string, { length, address }: { length: number; address?: string }, body: Buffer) {
  if (body.length !== length) return false;
  if (name === "state/inputs/readback.key") return /^[0-9a-f]{64}$/.test(body.toString("latin1"));
  if (!address) return true;
  try { return accountAddress(length === 32 ? Buffer.from("0x" + body.toString("hex")) : body) === address; } catch { return false; }
}
async function hostIdentities(setup: string) {
  const text = await readFile(join(setup, "public/identities.json"), "utf8").catch(error => {
    if (absent(error)) throw new CopyRefused("copy_record_missing", { path: IDENTITIES });
    throw error;
  });
  try {
    const identities = JSON.parse(text) as HostIdentities, { addresses } = identities;
    assert((["publisher", "operator", "live-feed"] as const).every(name => /^0x[0-9a-f]{40}$/.test(addresses[name])));
    return identities;
  } catch { throw new CopyRefused("copy_record_damaged", { path: IDENTITIES }); }
}
const ISSUER_KEY = "keys/issuer/issuer-ed25519.pkcs8.der";
/** A return stops when the issuer's key does not give the public key in its record. */
function checkIssuer(key: Buffer | undefined, record: Buffer | undefined) {
  let raw: { trust?: { spki?: unknown } } | undefined, derived: string | undefined;
  try { raw = JSON.parse(record!.toString("utf8")); } catch { /* Refused below. */ }
  const spki = raw?.trust?.spki;
  if (typeof spki !== "string") throw new CopyRefused("copy_record_damaged", { path: ISSUER_PUBLIC });
  try {
    derived = createPublicKey(createPrivateKey({ key: key!, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).toString("base64");
  } catch { /* Refused below. */ }
  if (derived !== spki) throw new CopyRefused("copy_key_damaged", { path: ISSUER_KEY });
  // A readable pair with a damaged public record still goes into the recovery copy.
  try { if (record && record.length <= 65536) return web2HostIssuerPublic(raw); } catch { /* Reported below. */ }
}
const REGISTRATION = "state/wizard/web2-wizard-original.json";
/** By the reading of the return itself. */
const registrationReads = (record: Buffer | undefined) => reads(() => returnedJournal(record!.toString("utf8")));
/** Add other missing objects to those already required by Live. */
function requiredMedia(application: string, index: Set<string>, now: number, gone: Set<string>) {
  const db = new DatabaseSync(application, { readOnly: true });
  const accepted = new Map<string, AcceptedMedia[]>(), replays = new Map<string, Replay>();
  try {
    const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
    const publication = has("live_swarm_publications") && db.prepare(`SELECT final_sequence, final_feed_index,
      final_payload_sha256, gateway_url, feed_owner, feed_topic FROM live_swarm_publications WHERE community_id=? AND broadcast_id=?`);
    const missingStems = has("media_submissions") && has("media_stems") && has("publication_jobs") ? missingStemRows(db) : [];
    function requireObject(row: AcceptedMedia) {
      const key = String(row.key);
      if (!row.key || !index.has(key)) gone.add(String(row.object || row.kind));
      else {
        const expected = accepted.get(key) ?? [];
        expected.push(row);
        accepted.set(key, expected);
      }
    }
    for (const [tables, query] of STORED) {
      if (!tables.every(has)) continue;
      const values: Record<string, number> = query.includes(":now") ? { now } : {};
      for (const row of db.prepare(query).iterate(values)) {
        if (row.kind === "Live") {
          // Newest first. A later upload cannot supply a missing part of an earlier playlist.
          const folder = String(row.object);
          let replay = replays.get(folder);
          if (!replay) {
            const final = row.closed && publication ? publication.get(String(row.community_id), String(row.broadcast_id)) : undefined;
            replay = { closed: !!row.closed, media: new Map(), final };
            replays.set(folder, replay);
          }
          replayEvent(replay, row);
        }
        requireObject(row);
      }
    }
    // A cover can be chosen even before the audio arrives. Only the cleanup
    // lease ends resumability before seal. Audio-only tables have no draft metadata.
    if (has("media_submissions") && db.prepare("SELECT 1 FROM pragma_table_info('media_submissions') WHERE name='metadata_json'").get()) {
      const community = db.prepare("SELECT * FROM application_identity WHERE id=1").get()?.community_id;
      const drafts = db.prepare(`SELECT post_id, json_extract(metadata,'$.draftArtwork.version') AS version,
          json_extract(metadata,'$.draftArtwork.sha256') AS sha256 FROM (
        SELECT post_id, CASE WHEN json_valid(metadata_json) THEN metadata_json END AS metadata
        FROM media_submissions WHERE upload_state<>'sealed' AND coalesce(upload_lease,'') NOT GLOB 'cleanup:*')
        WHERE metadata IS NULL OR json_extract(metadata,'$.draftArtwork') IS NOT NULL`);
      for (const { post_id, version, sha256 } of drafts.iterate()) {
        const key = community && typeof version === "string" && version ? `song-artwork/${community}/${post_id}/${version}` : null;
        requireObject({ key, object: key ?? `song cover for ${post_id}`, kind: "song cover", sha256 });
      }
    }
    // Retry reads the original even when the store has lost all reference to it.
    if (has("community_media")) {
      for (const row of db.prepare("SELECT body FROM community_media WHERE state='failed' AND expires_at>? AND json_valid(body)").iterate(now)) {
        const record = JSON.parse(String(row.body)) as MediaRecord;
        if (record?.sourceKey && mayRetry(record)) requireObject({ key: record.sourceKey, object: record.sourceKey,
          kind: "video source", bytes: record.sourceBytes, sha256: record.recordingSha256 });
      }
    }
    return { unnamed: [...gone], accepted, replays, missingStems };
  } finally { db.close(); }
}

type InstalledPlan = () => Promise<ReturnMigrationPlan>;

/** Check the snapshot before counting a complete copy: the signed installation record,
 * the community identity, any active upgrade, the release, schema, bindings, triggers and foreign keys. */
async function installationRecord(application: string, copy: CopiedInstallation, migrationPlan?: InstalledPlan) {
  const damaged = "the record of the installation is missing or damaged, and a return stops without it";
  const db = new DatabaseSync(application, { readOnly: true });
  try {
    const has = (type: string, name: string) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type=? AND name=?").get(type, name) !== undefined;
    const d1 = sqliteD1(db) as unknown as D1Database;
    const { original, digest, upgrade } = await readReturnedPlan(d1);
    if (typeof digest !== "string" || typeof original !== "string") return damaged;
    const parsed = await web2NativeOriginal(original);
    if (digest !== nativeDigest(parsed) || original !== nativeCanonical(parsed)) return damaged;
    // Read the snapshot without initializing a missing row or changing the recovery copy.
    const { draft } = parsed.record.body;
    const unavailable = "the community identity is missing or unreadable";
    try {
      const identity = db.prepare("SELECT community_id,community_origin FROM application_identity WHERE id=1").get();
      if (typeof identity?.community_id !== "string" || typeof identity.community_origin !== "string") return unavailable;
      if (identity.community_id !== draft.enrollment.communityId) return "the community ID differs from the signed installation";
      if (identity.community_origin !== draft.origin) return "the community origin differs from the signed installation";
    } catch { return unavailable; }
    let verifiedUpgrade: Awaited<ReturnType<typeof web2NativeUpgrade>> | undefined;
    if (has("table", "_pirate_web2_active_release")) {
      const active = db.prepare("SELECT original_digest,generation,upgrade_digest,release_sha256 FROM _pirate_web2_active_release WHERE singleton=1")
        .get() as { original_digest?: unknown; generation?: unknown; upgrade_digest?: unknown; release_sha256?: unknown } | undefined;
      if (active?.original_digest !== digest || typeof upgrade !== "string") return damaged;
      const upgraded = await web2NativeUpgrade(upgrade, original);
      if (active.generation !== upgraded.upgrade.record.body.generation ||
        active.upgrade_digest !== upgraded.upgradeDigest ||
        active.release_sha256 !== upgraded.upgrade.releaseSha256 ||
        upgrade !== nativeCanonical(upgraded.upgrade)) return damaged;
      verifiedUpgrade = upgraded;
    }
    if (!has("table", "_pirate_linux_migrations") || !has("table", "_pirate_web2_schema")) return damaged;
    // Check the snapshot a return would receive. An unreadable release still leaves a recovery copy.
    const plan = await migrationPlan?.();
    if (!plan?.migrations.length || !await madeByRelease(d1, plan)) return damaged;
    if (!["native_original_no_update", "native_business_no_update"].every(name => has("trigger", name))) return damaged;
    // Compare every object. Unlike the return transaction, this read has no temporary guard to exclude.
    const whole = db.prepare(`SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND schema_json=(
      SELECT json_group_array(json_array(type,name,tbl_name,sql))
      FROM (SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name))`).get() !== undefined &&
      db.prepare("SELECT 1 FROM native_business_bindings WHERE original_digest IS NOT ?").get(digest) === undefined &&
      db.prepare("PRAGMA foreign_key_check").get() === undefined;
    return whole ? { problems: await installationProblems(db, parsed, copy, verifiedUpgrade),
      config: draft.configuration, durableScope: parsed.durableScope, installationId: parsed.record.body.installationId,
      primaryIdentity: {
        hostInstallationId: parsed.record.body.installationId,
        origin: draft.origin,
        hostFingerprint: parsed.record.body.hostFingerprint,
        communityId: draft.enrollment.communityId,
        installationId: draft.enrollment.installationId,
        enrollmentId: draft.enrollment.enrollmentId,
        upgraded: has("table", "_pirate_web2_active_release"),
      } } : damaged;
  } catch { return damaged; } finally { db.close(); }
}

/** An upgrade or a restore that is not finished. The database and the records can
 * then belong to different versions. */
async function refuseUnfinished(state: string) {
  for (const name of ["plans/web2-upgrade-journal.json", "plans/web2-restore-journal.json", "maintenance/maintenance-guard.json"]) {
    const there = await lstat(join(state, name)).then(() => true, error => { if (absent(error)) return false; throw error; });
    if (there) throw new CopyRefused("copy_upgrade_unfinished", { path: name });
  }
  const name = "control/active-web2-service.json";
  const holder = await readFile(join(state, name), "utf8").catch(error => { if (absent(error)) return "{}"; throw error; });
  if ((JSON.parse(holder) as { ownerKind?: string }).ownerKind === "web2-upgrade-cli") throw new CopyRefused("copy_upgrade_unfinished", { path: name });
}

const REMOVED = "removed by the site meanwhile";
function provisionFor(name: string) {
  const host = /^setup\/public\/host-[a-f0-9]{16}\//.exec(name);
  return host && host[0] + "provision.json";
}

const openSource = (path: string) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
/** From an open file, so that one which the site removes is still read to its end. */
async function reading<T>(file: FileHandle, use: (size: number, content: AsyncGenerator<Buffer>) => Promise<T>) {
  try {
    const before = await file.stat({ bigint: true });
    assert(before.isFile(), "copy_source_changed");
    return await use(Number(before.size), (async function* () {
      const last = Number(before.size) - 1;
      if (last >= 0) for await (const part of file.createReadStream({ autoClose: false, start: 0, end: last, highWaterMark: 256 * 1024 })) yield part as Buffer;
      const after = await file.stat({ bigint: true });
      assert(after.size === before.size && after.mtimeNs === before.mtimeNs, "copy_source_changed");
    })());
  } finally { await file.close(); }
}

/** The files whose bytes the object store's index names, each with its object's
 * name, its length and the MD5 that the store made when it wrote the file. Also
 * those of unfinished uploads. */
function blobs(db: DatabaseSync, liveKeys: Map<string, string>) {
  const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
  const metadata = db.prepare("PRAGMA table_info(_mf_objects)").all().some(row => row.name === "custom_metadata")
    ? "CASE WHEN json_valid(custom_metadata) THEN custom_metadata END" : "NULL";
  const whole = has("_mf_objects") ? db.prepare(`SELECT blob_id AS id, key, size, etag AS md5,
    json_extract(${metadata},'$.nonce') AS nonce, json_extract(${metadata},'$.sha256') AS sha256,
    json_extract(${metadata},'$.ingestsha256') AS ingestSha256
    FROM _mf_objects WHERE blob_id IS NOT NULL`).all() : [];
  const rows = [
    ...whole,
    ...has("_mf_multipart_parts") ? db.prepare("SELECT blob_id AS id, coalesce(key, upload_id) AS key, size, checksum_md5 AS md5 FROM _mf_multipart_parts LEFT JOIN _mf_multipart_uploads USING(upload_id)").all() : [],
  ].map((row, i) => {
    const id = String(row.id), object = String(row.key);
    // Setups and link pointers are single writes. Ignore unfinished parts.
    if (i < whole.length && /^live\/[^/]+\/(?:setup|payment-link)\//.test(object)) liveKeys.set(id, object);
    return [id, { object, size: Number(row.size), md5: String(row.md5), whole: i < whole.length,
      ingestSha256: typeof row.ingestSha256 === "string" ? row.ingestSha256 : undefined,
      nonce: typeof row.nonce === "string" ? row.nonce : undefined, sha256: typeof row.sha256 === "string" ? row.sha256 : undefined }] as const;
  });
  assert(rows.every(([id]) => /^[0-9a-f]{1,128}$/.test(id)), "copy_object_index_invalid");
  return rows;
}

/** The names of all whole objects in the store. */
const objectKeys = (db: DatabaseSync) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='_mf_objects'").get() === undefined
  ? [] : db.prepare("SELECT key FROM _mf_objects").all().map(row => String(row.key));

interface Source { path: string; name: string }

export async function writeCommunityCopy(input: {
  site: string; publicKey: KeyObject; out: Writable;
  /** The installation's folders. community-copy-files.ts names what is taken. */
  state: string; keys: string; setup: string;
  /** Files at paths that only the signed policy names, and the wallet of the drawing key. */
  policy: ReturnType<typeof policyFiles>;
  /** Without it the files that must fit the site's configuration are only read by themselves. */
  about?: CopiedSite;
  /** Without the installed release's plan a copy can only be incomplete. */
  migrationPlan?: InstalledPlan;
  /** The setup record that only root can read. */
  steps: Buffer;
  readSpace?: ReadFilesystemSpace;
}) {
  const { state, keys, setup } = input, work = join(state, copyWork());
  await privateDirectory(state);
  await privateDirectory(keys);
  const { primary, handshake, drawing } = input.policy;
  let primaryHost: HostIdentities | undefined;
  if (primary) {
    primaryHost = await hostIdentities(setup);
    primaryFolder(primary, keys);
    await verifiedPrimaryIdentity(primary);
    assert(primaryHost.hostname === primary.hnsHostname, "hns_primary_selection_invalid");
  }
  await clearCopyWork(state);
  await refuseUnfinished(state);
  const tokens = new Set(input.policy.tokens), removed: { path: string; reason: string }[] = [];

  // Keep observations from every scan. An optional file seen once, even as
  // a link, cannot silently become an absent file before the final read.
  let predecessor: string | undefined;
  const observedPractice = new Set<string>();
  const uncheckedPractice = new Map<string, string>();
  /** What is there now. The site can add a store or its first media at any time. */
  async function scan() {
    const wantedKeys = new Set(input.policy.keys), telegramLogs: Source[] = [];
    const databases: Source[] = [], files: Source[] = [], blobFolders: string[] = [], leftOut: { path: string; reason: string }[] = [];
    async function visit(root: CopyRoot, top: string, inside = "") {
      for (const entry of await readdir(join(top, inside), { withFileTypes: true })) {
        const below = inside + entry.name, path = join(top, below), name = `${root}/${below}`;
        const taken = (patterns: RegExp[]) => patterns.some(pattern => pattern.test(below));
        const isDatabase = (at: string) => root === "state" && DATABASES.some(pattern => pattern.test(at));
        const reason = tokens.has(path) ? "token" : leftOutReason(root, below);
        if (name === STEPS || path === work) continue; // The caller read the first. The second is this copy's own.
        // Observe restart loss without relaxing source read failures for it.
        if (PRACTICE_FILES.has(name) || name === PRACTICE_RESTART) observedPractice.add(name);
        if (root === "state" && !inside && (!entry.isDirectory() || reason) &&
          [...PRACTICE_FILES].some(file => file.startsWith(name + "/")))
          uncheckedPractice.set(name, "the copy could not inspect this folder for activation records");
        if (reason) leftOut.push({ path: name, reason });
        else if (entry.isDirectory() && await notOurs(root, below, path)) leftOut.push({ path: name, reason: NOT_OURS });
        else if (entry.isDirectory()) {
          // The index says which of these belong to an object. See below.
          if (entry.name === "blobs" && name.startsWith(`state/${OBJECTS}/`)) blobFolders.push(path);
          else await visit(root, top, below + "/");
        } else if (!entry.isFile()) leftOut.push({ path: name, reason: entry.isSymbolicLink() ? "link" : "socket or device" });
        else if (isDatabase(below)) databases.push({ path, name });
        else if (isDatabase(below.replace(/-(wal|shm|journal)$/, ""))) {
          // A log without its database still belongs in recovery.
          if (name.startsWith("state/data/telegram/") && /-(wal|journal)$/.test(below))
            telegramLogs.push({ name, path });
        } else if (wantedKeys.delete(path) || taken(FILES[root])) files.push({ path, name });
        else leftOut.push({ path: name, reason: "unknown" });
      }
    }
    await visit("state", state);
    await visit("keys", keys);
    await visit("setup", setup);
    // Without it the copy would look whole and could not bring the community back.
    for (const path of wantedKeys) throw new CopyRefused("copy_key_outside_folders", { path });
    for (const path of NEEDED_KEYS) if (!files.some(row => row.name === path)) throw new CopyRefused("copy_key_missing", { path });
    for (const [path, pattern] of NEEDED_RECORDS) if (!files.some(row => pattern.test(row.name))) throw new CopyRefused("copy_record_missing", { path });
    return { databases, files, blobFolders, leftOut, telegramLogs };
  }

  async function room() {
    const needed = copyNeeds(await databaseBytes(state));
    const { free } = await (input.readSpace ?? readFilesystemSpace)(state);
    if (free < needed) throw new CopyRefused("copy_space_insufficient", { freeBytes: free, neededBytes: needed });
  }
  await scan();
  await room();
  const { addresses } = primaryHost ?? await hostIdentities(setup);

  const writer = copyWriter(input.out, input.site, input.publicKey);
  let count = 0;
  /** Names and paths of keys that are compared with another file, and their bytes as they went into the copy. */
  const compared = new Set([...TOGETHER, ISSUER_KEY, ISSUER_PUBLIC, BACKEND, REGISTRATION, handshake?.key, handshake?.certificate,
    primary?.tlsKeyFile, primary?.tlsCertFile]), bytes = new Map<string | undefined, Buffer>();
  let attended = false, manual = false;
  const unread = new Set<string>();
  const archives = new Map<string, string>();
  const add = (name: string, file: FileHandle, measure?: ReturnType<typeof measureBlob>, parts?: Buffer[]) => reading(file, async (length, content) => {
    const page = PAGE_ARCHIVE.test(name) && length > 0 && length <= 64 * 1024 ** 2 ? createHash("sha256") : undefined;
    await writer.file(name, length, measure || page ? (async function* () {
      for await (const part of content) { measure?.update(part); page?.update(part); parts?.push(part); yield part; }
    })() : content);
    if (page) archives.set(name, page.digest("hex"));
    count++;
  });
  const digests = new Map<string, CopiedBlob>();
  // Remember the bytes sent, by immutable blob ID. A later round can replace the
  // setup or pointer at the same key. Only retain these small JSON records.
  const liveRecords = new Map<string, unknown>();
  const liveKeys = new Map<string, string>();
  async function addBlob(id: string, index: IndexedBlob, { name, file }: { name: string; file: FileHandle }) {
    const measure = measureBlob(index);
    const parts: Buffer[] | undefined = liveKeys.has(id) && lengths.get(id)! <= 64 * 1024 ? [] : undefined;
    await add(name, file, measure, parts);
    if (parts) {
      try { liveRecords.set(id, JSON.parse(Buffer.concat(parts).toString("utf8"))); }
      catch { /* Keep the archive. Check required records below. */ }
    }
    digests.set(id, measure.finish());
    copied.add(id);
  }
  /** A small file that the site writes in place can change while it is read. */
  async function addFile(name: string, path: string) {
    const known = KEYS.get(name);
    const key = known ? { length: known.length, address: known.account && addresses[known.account] }
      : path === drawing?.key ? { length: 66, address: drawing.wallet.toLowerCase() } : undefined;
    const practice = PRACTICE_FILES.has(name) || name === predecessor;
    // Hash both small and large pages on the stream. Only a failure before
    // the frame begins can leave a usable copy without this file.
    if (!key && !input.policy.keys.includes(path) && PAGE_ARCHIVE.test(name)) {
      const file = await openSource(path).catch((error: NodeJS.ErrnoException) => {
        if (!["ENOENT", "EACCES", "EPERM", "ELOOP"].includes(error.code ?? "")) throw error;
        removed.push({ path: name, reason: absent(error) ? REMOVED : "the copy could not read it" });
      });
      if (file) await add(name, file);
      return;
    }
    const stream = !key && (await size(path)) > 16 * 1024 ** 2;
    if (stream) {
      // A streamed record exceeds the return reader's bound. Keep it for recovery.
      if (name === provisionFor(name) ||
          input.about?.approval && (name === APPROVED_INPUTS || NEEDED_TO_POST.includes(name))) unread.add(name);
    }
    for (let attempt = 1; ; attempt++) {
      let body: Buffer;
      try {
        // Catch an unreadable source before writing a frame. A failed stream
        // must still abort the archive.
        if (stream) return add(name, await openSource(path));
        body = await reading(await openSource(path), async (_, content) => {
          const parts: Buffer[] = [];
          for await (const part of content) parts.push(part);
          return Buffer.concat(parts);
        });
      } catch (error) {
        if (stream && !practice) throw error;
        if (absent(error) && (NEEDED_KEYS.includes(name) || input.policy.keys.includes(path))) throw new CopyRefused("copy_key_missing", { path: name });
        if (absent(error) && NEEDED_RECORDS.some(([, pattern]) => pattern.test(name))) throw new CopyRefused("copy_record_missing", { path: name });
        if (absent(error)) { removed.push({ path: name, reason: REMOVED }); return; }
        if (practice && !input.policy.keys.includes(path) &&
          ["EACCES", "ELOOP", "EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          removed.push({ path: name, reason: "the copy could not read it" });
          return;
        }
        if (attempt === 5 || (error as Error).message !== "copy_source_changed") throw error;
        continue;
      }
      // The Wizard makes some of its records empty and writes them right after.
      if (!body.length && attempt < 5 && name.startsWith("state/wizard/")) { await pause(250); continue; }
      if (key && !keyWhole(name, key, body)) throw new CopyRefused("copy_key_damaged", { path: name });
      for (const id of [name, path]) if (compared.has(id) || ENS_ADMISSION.test(id)) bytes.set(id, body);
      if (PAGE_RECORD.test(name)) bytes.set(name, body);
      if (primary && isPrimaryApprovalFile(name) && body.length <= PRIMARY_APPROVAL_MAX_BYTES) bytes.set(name, body);
      if (READ_ALONE.some(([pattern, read]) => pattern.test(name) && !reads(() => read(body)))) unread.add(name);
      if (AGENT.test(name)) {
        const role = postingRole(body, join(keys, "roles/service-auth.txt"));
        attended ||= role === "attended";
        manual ||= role === "manual";
      }
      await writer.file(name, body.length, [body]);
      count++;
      return;
    }
  }

  const lengths = new Map<string, number>();
  /** Undefined if the site removed it, or made its folder after the scan. */
  async function openBlob(folders: string[], id: string) {
    for (const folder of folders) {
      try {
        const file = await openSource(join(folder, id));
        lengths.set(id, (await file.stat()).size);
        return { name: `state/${folder.slice(state.length + 1)}/${id}`, file };
      } catch (error) { if (!absent(error)) throw error; }
    }
    return undefined;
  }

  await mkdir(work, { mode: 0o700 });
  // The store writes an object's bytes before its row, removes them after it and
  // never changes them. So media can go first, in rounds, while the site runs.
  const copied = new Set<string>(), late: { id: string; name: string; file: FileHandle }[] = [];
  const absences = new Map<string, number>(), lost = (id: string) => (absences.get(id) ?? 0) >= LOST;
  const missed = (id: string) => { absences.set(id, (absences.get(id) ?? 0) + 1); };
  const closeLate = async () => { for (const { file } of late.splice(0)) await file.close(); };
  try {
    for (let round = 1; ; round++) {
      if (round > ROUNDS) throw new CopyRefused("copy_media_unsettled");
      const { databases: scanned, files, blobFolders, leftOut, telegramLogs } = await scan();
      const telegram = new TelegramCopy(state, work, scanned, files, telegramLogs);
      const databases = telegram.ordinary;
      if (round > 1) await room();
      const { held, release } = holdMoment(databases);
      let named: Map<string, IndexedBlob>, stored: Set<string>;
      try {
        telegram.hold();
        liveKeys.clear();
        named = new Map(held.filter(row => row.name.startsWith(`state/${OBJECTS}/`)).flatMap(row => blobs(row.db, liveKeys)));
        const wanted = [...named.keys()].filter(id => !copied.has(id) && !lost(id));
        if (round === 1 || wanted.length > FEW) {
          telegram.release();
          release();
          for (const id of wanted) {
            const blob = await openBlob(blobFolders, id);
            if (blob) await addBlob(id, named.get(id)!, blob); else missed(id);
          }
          continue;
        }
        // A store that the site made since the scan is not held, and nothing here would name its objects.
        const again = await scan();
        if (again.databases.some(row => !scanned.some(one => one.path === row.path))) continue;
        if (again.telegramLogs.some(log => !telegramLogs.some(one => one.path === log.path) &&
            !scanned.some(one => one.path === log.path.replace(/-(wal|journal)$/, "")))) continue;
        // The one moment. What the site removes from here on stays readable.
        for (const id of wanted) {
          const blob = await openBlob(blobFolders, id);
          if (blob) late.push({ id, ...blob }); else missed(id);
        }
        if (late.length < wanted.filter(id => !lost(id)).length) { await closeLate(); continue; }
        stored = new Set(held.filter(row => row.name.startsWith(`state/${OBJECTS}/`)).flatMap(row => objectKeys(row.db)));
        for (const [number, { db }] of held.entries()) await snapshotDatabase(db, join(work, String(number)));
        await telegram.snapshot();
      } finally { try { telegram.release(); } finally { release(); } }
      const application = [...databases.entries()].flatMap(([number, row]) => {
        const appCopy = join(work, String(number));
        const live = finishSnapshot(row.name, appCopy, stored);
        return live ? [{ name: row.name, appCopy, live }] : [];
      });
      if (application.length !== 1) throw new CopyRefused("copy_community_database_not_one", { found: application.map(row => row.name) });
      const { appCopy, live, name: appName } = application[0]!;
      // Without the disk of the media the store makes a new index at the first request, and
      // the site soon fills it again. Only the community's own rows say what was in the old one.
      const { unnamed, accepted, replays, missingStems } = requiredMedia(appCopy, stored, Date.now(), live.gone);
      const indexGone = !databases.some(row => row.name.startsWith(`state/${OBJECTS}/`)) && (blobFolders.length > 0 || unnamed.length > 0);

      await writer.file(STEPS, input.steps.length, [input.steps]); count++;
      // Read the completion once, before its referenced predecessor. Avoid
      // retaining every historical upgrade in memory.
      const completion = files.find(row => row.name === COMPLETED);
      if (completion) {
        await addFile(completion.name, completion.path);
        predecessor = copiedPredecessor(bytes.get(COMPLETED));
        if (predecessor) compared.add(predecessor);
      }
      for (const row of files) if (row !== completion && row.name !== TELEGRAM_STATE) await addFile(row.name, row.path);
      for (const name of observedPractice) if (!bytes.has(name))
        uncheckedPractice.set(name, "the copy saw this activation record but could not check its contents");
      // Each account file was checked against the first read. The record
      // that actually entered the archive must still name those same accounts.
      let identities: HostIdentities | undefined;
      const sameAccounts = reads(() => {
        identities = JSON.parse(bytes.get(IDENTITIES)!.toString("utf8")) as HostIdentities;
        for (const account of ["publisher", "operator", "live-feed"] as const)
          assert(identities.addresses[account] === addresses[account]);
      });
      const authority = bytes.get(AUTHORITY);
      if (!authority || identities && !authorityWhole(authority, identities)) unread.add(AUTHORITY);
      const issuer = checkIssuer(bytes.get(ISSUER_KEY), bytes.get(ISSUER_PUBLIC));
      if (!issuer) unread.add(ISSUER_PUBLIC);
      const installation = await installationRecord(appCopy, { database: appName, files: bytes,
        issuer, currentDigest: input.about?.runtimePolicyDigest }, input.migrationPlan);
      const bot = await telegram.write({
        installation: typeof installation === "string" ? undefined : installation,
        backend: bytes.get(BACKEND), issuer, currentDigest: input.about?.runtimePolicyDigest,
        async file(name, path) { await add(name, await openSource(path)); },
        async bytes(name, body) { await writer.file(name, body.length, [body]); count++; },
      });
      const journal = databases.findIndex(row => row.name === "state/" + PIN_JOURNAL);
      const pins = typeof installation === "string" ? undefined : publishedPinReport(appCopy,
        journal < 0 ? undefined : join(work, String(journal)), installation.installationId, installation.config, ANSWERED);
      if (primary) {
        // These bytes can change after the first check. Never finish a copy with a different pair.
        const pem = bytes.get(primary.tlsCertFile);
        assert(pem && hash(pem) === primary.tlsCertSha256 && certificateFits(bytes.get(primary.tlsKeyFile), pem),
          "hns_primary_identity_unavailable");
      }
      for (const [number, row] of databases.entries()) {
        const copy = join(work, String(number));
        await add(row.name, await openSource(copy));
        await removeSlowly(copy);
      }
      for (let blob; (blob = late.shift());) await addBlob(blob.id, named.get(blob.id)!, blob);
      await refuseUnfinished(state); // One can have begun without the lock of setup.
      // A damaged file is copied as it is, because it is all there is.
      const damagedMedia = new Map<string, string>();
      for (const [id, index] of named) {
        const { object, size, md5, whole } = index, sent = digests.get(id);
        const expected = accepted.get(object), name = String(expected?.[0]?.object ?? object);
        if (lost(id)) damagedMedia.set(name, "its file is missing on the server");
        else if (sent?.size !== size) damagedMedia.set(name, "its file has another length than the index says");
        else if (/^[0-9a-f]{32}$/.test(md5) && sent?.md5 !== md5)
          damagedMedia.set(name, "its file has other content than the index says");
        const replay = replays.get(name);
        if (replay?.playlist === object && playable(replay, sent?.playlist, identities?.addresses?.["live-feed"])) replays.delete(name);
        if (whole && sent && expected?.every(row => agrees(row, index, sent))) accepted.delete(object);
      }
      for (const folder of replays.keys()) if (!damagedMedia.has(folder))
        damagedMedia.set(folder, "the retained Live playlist or its published media is incomplete");
      for (const rows of accepted.values()) {
        const object = String(rows[0]!.object), kind = rows[0]!.kind;
        if (damagedMedia.has(object)) continue;
        damagedMedia.set(object, kind === "audio" ? "the indexed audio is missing or differs from the accepted recording"
          : `the indexed ${kind} is missing or does not match the accepted data`);
      }
      for (const [id, object] of liveKeys) {
        const body = liveRecords.get(id);
        const order = live.orders.get(object);
        if (order && setupForOrder((body ?? null) as StoredLiveSetup | null, order)) live.orders.delete(object);
        const setupId = live.pointers.get(object);
        if (setupId && /^[a-f0-9-]{36}$/.test(setupId) && (body as { setupId?: unknown } | null)?.setupId === setupId)
          live.pointers.delete(object);
      }
      for (const object of live.orders.keys()) if (!damagedMedia.has(object))
        damagedMedia.set(object, "the Live setup is unreadable or does not match its paid order");
      for (const object of live.pointers.keys()) if (!damagedMedia.has(object))
        damagedMedia.set(object, "the Live link pointer is unreadable or names a different setup");
      for (const [object, reason] of live.problems) if (!damagedMedia.has(object)) damagedMedia.set(object, reason);
      for (const object of unnamed) damagedMedia.delete(object);
      const notComplete = [...damagedMedia].map(([object, reason]) => ({ object, reason }));
      if (indexGone) notComplete.push({ object: `state/${OBJECTS}`, reason: "the index of all media is missing on the server" });
      for (const object of unnamed) notComplete.push({ object, reason: "the site's index of media does not name it" });
      for (const problem of missingStems) notComplete.push(problem);
      const media = notComplete.length;
      if (pins?.problem) notComplete.push({ object: "state/" + PIN_JOURNAL, reason: pins.problem });
      if (bot.problem) notComplete.push(bot.problem);
      const renewed = files.some(row => row.name.startsWith("state/") && RENEWED.test(row.name.slice("state/".length)));
      if (renewed)
        notComplete.push({ object: "publishing permission", reason: "it was renewed, and a return cannot bring such a site back yet" });
      const carried = new Set(files.map(row => row.name));
      for (const row of removed) carried.delete(row.path);
      // Return reads every carried host before choosing one. READ_ALONE checks the records that exist.
      const provisions = new Set<string>();
      for (const name of carried) {
        const provision = provisionFor(name);
        if (provision) provisions.add(provision);
      }
      for (const object of provisions) if (!carried.has(object))
        notComplete.push({ object, reason: "the host record is missing, and a return stops without it" });

      // Setup supplies the credential before approval. A staged request with that
      // credential may still be waiting. Losing the agent file cannot turn off the installed gate.
      const configured = !!input.about?.approval && !renewed;
      const [credential, request, proof] = NEEDED_TO_POST;
      // Both delivery modes supply managed inputs. Only an explicit manual role
      // with no attended evidence can use the two delivered files alone.
      const manualDelivery = manual && !attended && !carried.has(request) && !carried.has(proof) && carried.has(credential);
      // A publishing receipt outlives the approved inputs and proof. A staged
      // request by itself, or a private practice receipt, proves no approval.
      const activated = !renewed && carried.has("state/plans/web2-publishing-activation-applied.json");
      const attendedDelivery = attended || configured && !manualDelivery;
      const approved = carried.has(proof) || attendedDelivery && carried.has(APPROVED_INPUTS)
        || activated && (attendedDelivery || carried.has(request));
      if (approved || configured && !carried.has(credential)) {
        for (const object of [APPROVED_INPUTS, ...NEEDED_TO_POST]) if (!carried.has(object))
          notComplete.push({ object, reason: "it is missing on the server, and nobody can post without it" });
      }
      if (typeof installation === "string") notComplete.push({ object: appName, reason: installation });
      else notComplete.push(...installation.problems.filter(row => !uncheckedPractice.has(row.object)));
      for (const [object, reason] of uncheckedPractice) notComplete.push({ object, reason });
      if (!sameAccounts) notComplete.push({ object: IDENTITIES, reason: "the copied account addresses do not match the copied keys" });
      if (!registrationReads(bytes.get(REGISTRATION)))
        notComplete.push({ object: REGISTRATION, reason: "it is damaged or names no finished registration, and a return stops without one" });
      for (const object of unread) if (!PRACTICE_FILES.has(object) || !notComplete.some(row => row.object === object))
        notComplete.push({ object, reason: "it is damaged, and a return stops with it" });
      const { damaged, unchecked, nameless } = await damagedTogether(bytes, work, identities, input.about, renewed,
        primary && { hostnameMode: "hns-primary", hostname: primary.hnsHostname });
      for (const object of damaged)
        if (!notComplete.some(row => row.object === object))
          notComplete.push({ object, reason: "it is damaged, and a site that comes back would not start or could not post with it" });
      for (const object of unchecked) notComplete.push({ object, reason: "it could not be checked, so pull again" });
      if (nameless) notComplete.push({ object: nameless, reason: "it is missing or damaged, and a return cannot bring the .eth name back with its key" });
      for (const row of await copiedPageProblems(bytes, async (name, receipt) => {
        assert(archives.get(name) === receipt.carSha256);
      })) if (!notComplete.some(other => other.object === row.object)) notComplete.push(row);
      // Setup makes this key once. A new one needs a new record at the name.
      if (handshake) {
        const named = (path: string) => path.startsWith(keys + "/") ? "keys" + path.slice(keys.length) : path;
        const gone = (["key", "certificate"] as const).filter(what =>
          !files.some(row => row.path === handshake[what] && !removed.some(one => one.path === row.name)));
        for (const what of gone)
          notComplete.push({ object: named(handshake[what]), reason: `the ${what} of the Handshake name ${handshake.name} is missing on the server` });
        if (!gone.length && !certificateFits(bytes.get(handshake.key), bytes.get(handshake.certificate)))
          notComplete.push({ object: named(handshake.key), reason: `the key of the Handshake name ${handshake.name} does not fit its certificate` });
      }
      if (primary) {
        notComplete.push(...primaryApprovalProblems({
          primary,
          carried,
          bytes,
          issuer,
          currentDigest: input.about?.runtimePolicyDigest,
          installation: typeof installation === "string" ? undefined : installation.primaryIdentity,
        }));
      }
      // Also in the copy itself, because nobody may have read the answer of this run.
      const holds = {
        // Includes reservations that never issued a link. No conclusion about payment.
        ...(live.withoutEvidence ? { liveOrdersWithoutLinkEvidence: live.withoutEvidence } : {}),
        ...(pins?.carried ? { carriedVideoHolds: pins.carried } : {}),
        ...(pins?.carriedSongs ? { carriedSongHolds: pins.carriedSongs } : {}),
      };
      const report = { notComplete, leftOut: [...leftOut, ...removed] }, text = Buffer.from(JSON.stringify({ ...report, ...holds, createdAt: writer.header.createdAt }));
      await writer.file(REPORT, text.length, [text]); count++;
      // The machine that pulls reads a short answer, in which no list of media hides a file
      // that the site needs. The copy has the whole lists.
      if (pins?.short) notComplete[media]!.reason = pins.short;
      const first = notComplete.length > ANSWERED ? [...notComplete.slice(media), ...notComplete.slice(0, media)] : notComplete;
      const more = Object.fromEntries(Object.entries(report).filter(([, rows]) => rows.length > ANSWERED).map(([list, rows]) => [list, rows.length]));
      return await writer.finish({ ...holds, files: count, databases: databases.length + bot.databases, objects: copied.size,
        notComplete: first.slice(0, ANSWERED), leftOut: report.leftOut.slice(0, ANSWERED), ...(Object.keys(more).length ? { all: more } : {}) });
    }
  } finally {
    await closeLate();
    await removeCopyWork(work);
  }
}
