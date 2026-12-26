/** Copies what only this server holds while the site runs: its databases, keys,
 * records and media. The bytes go straight into the encrypted stream. Only the
 * databases first need room on the disk, for one copy each. Media goes first, then
 * all databases as they are at one moment, then the few media files since. */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createHash, createPrivateKey, createPublicKey, type Hash, type KeyObject } from "node:crypto";
import type { Writable } from "node:stream";
import { backup, DatabaseSync } from "node:sqlite";
import { AGENT, APPROVED_INPUTS, asksForApproval, COIN_DATABASE_PATTERN, COIN_KEY_PATTERN, COIN_NETWORK_RECORD, COIN_NETWORKS, databaseBytes, NEEDED_TO_POST, NOT_OURS, notOurs, DATABASES, FILES, leftOutReason, NEEDED_KEYS, NEEDED_RECORDS, readCopiedCoinNetwork, RENEWED, type CopiedCoinNetwork, type CopyRoot } from "./community-copy-files.ts";
import { damagedTogether, ENS_ADMISSION, READ_ALONE, reads, TOGETHER, type CopiedSite } from "./community-copy-checks.ts";
import { copyWriter, databaseWhole, REPORT } from "./community-copy-format.ts";
import { recordCompleteCopy } from "./community-copy-status.ts";
import { returnedJournal } from "./community-return-files.ts";
import { privateDirectory } from "./backend-state.ts";
import { accountAddress, certificateFits, type HostIdentities } from "./web2-host-keys.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal, web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import { copyNeeds } from "../../packages/community-media/room.ts";
import { PUBLIC_RETENTION_MS } from "../../packages/community-media/validation.ts";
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

/** Nobody stays signed in on a new server. Overwrites the rows in this snapshot. */
function dropSessions(db: DatabaseSync) {
  const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
  db.exec("PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON");
  for (const table of ["community_sessions", "login_challenges"]) if (has(table)) db.exec(`DELETE FROM ${table}`);
}

const sqliteDamaged = (error: unknown) =>
  [11, 26].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff);

/** Opens every database, then starts a read transaction on each in one go. What
 * is copied from them afterwards is what they held at this one moment, whatever
 * the site writes meanwhile. Only a store without WAL is not held, because that
 * would block its writers; its own copy is still whole. */
function holdMoment(rows: { path: string; name: string }[]) {
  const held: { name: string; db: DatabaseSync }[] = [];
  const release = () => { for (const { db } of held.splice(0)) db.close(); };
  const checked = <T>(name: string, use: () => T): T => {
    try { return use(); }
    catch (error) {
      if (sqliteDamaged(error)) throw new CopyRefused("copy_database_damaged", { path: name });
      throw error;
    }
  };
  try {
    for (const { path, name } of rows) held.push({ name, db: checked(name, () => new DatabaseSync(path, { readOnly: true, timeout: 10_000 })) });
    const wal = held.filter(({ db, name }) => checked(name, () => (db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string }).journal_mode === "wal"));
    for (const { db, name } of wal) checked(name, () => db.exec("BEGIN; SELECT count(*) FROM sqlite_schema"));
  } catch (error) { release(); throw error; }
  return { held, release };
}

/** SQLite's own online backup, in one step, so none of the site's transactions is
 * copied in part. */
const snapshotDatabase = (from: DatabaseSync, target: string) => backup(from, target, { rate: 0x7fff_ffff });

/** The full check that `open` makes too, so that a copy which is called good also
 * opens. It takes longer than the backup, so the site's stores are free by then. */
function finishSnapshot(name: string, target: string) {
  if (!databaseWhole(target)) throw new CopyRefused("copy_database_damaged", { path: name });
  const db = new DatabaseSync(target);
  try {
    // One file, without a log beside it.
    db.exec("PRAGMA journal_mode=DELETE");
    dropSessions(db);
    // As for the backup of an upgrade: only the application's database has both.
    return ["native_application_original", "application_identity"].every(table =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined);
  } finally { db.close(); }
}

/** What must be in the store at `now`, by the rows that name it. The site removes
 * unfinished uploads, old videos and old recordings, and keeps the rows of some of
 * them. It marks an old video once the owner's storage has confirmed that it has it. It removes the original of a video while it posts it, before the row says so. */
const STORED: [tables: string[], query: string][] = [
  [["media_submissions"], "SELECT object_key AS key, object_key AS object FROM media_submissions WHERE upload_state='sealed'"],
  [["media_stems"], "SELECT object_key AS key, object_key AS object FROM media_stems WHERE state='sealed'"],
  [["publication_jobs", "media_submissions"], `SELECT key, key AS object FROM (
    SELECT 'song-artwork/'||json_extract(j.authority_json,'$.communityId')||'/'||s.post_id||'/'||json_extract(j.authority_json,'$.artwork.version') AS key
    FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id
    WHERE s.upload_state='sealed' AND json_extract(j.authority_json,'$.artwork.version') IS NOT NULL)
    WHERE key IS NOT NULL`],
  [["community_profiles"], `SELECT 'profile-media/'||community_id||ref AS key, 'profile-media/'||community_id||ref AS object FROM (
    SELECT community_id, avatar_ref AS ref FROM community_profiles WHERE avatar_ref LIKE '/api/public/authors/%'
    UNION ALL
    SELECT community_id, cover_ref AS ref FROM community_profiles WHERE cover_ref LIKE '/api/public/authors/%')`],
  [["community_media"], `SELECT key, key AS object FROM (
    SELECT json_extract(body,CASE WHEN state IN ('queued','processing') THEN '$.sourceKey' ELSE '$.renditionKey' END) AS key
    FROM community_media WHERE state IN ('queued','processing','publishing') OR state='ready' AND expires_at>:now AND
      (purpose='private-review' OR ready_at>:now-${PUBLIC_RETENTION_MS} OR json_extract(body,'$.danceIntent')='new_choreography' OR
        json_extract(body,'$.renditionTrimmed') IS NULL))
    WHERE key IS NOT NULL`],
  // One broadcast has thousands of files, so the answer names it once.
  [["live_broadcasts", "live_swarm_publication_events"], `SELECT folder||'/swarm-version/'||printf('%08d',sequence)||'/'||path AS key, folder AS object FROM (
    SELECT 'live/'||community_id||'/broadcast/'||broadcast_id AS folder, sequence, path
    FROM live_swarm_publication_events JOIN live_broadcasts USING(community_id,broadcast_id)
    WHERE admission_state IN ('live','ended') AND json_extract(broadcast_json,'$.replayUntilMs')>:now AND
      json_extract(broadcast_json,'$.replayLostAtMs') IS NULL)`],
  // What was paid for a Live that has not begun. Without its setup the Live cannot start.
  [["live_paid_orders", "live_broadcasts"], `SELECT key, key AS object FROM (
    SELECT 'live/'||community_id||'/setup/'||setup_id||'.json' AS key FROM live_paid_orders o
    WHERE tx IS NOT NULL AND NOT EXISTS(SELECT 1 FROM live_broadcasts b WHERE b.community_id=o.community_id AND
      b.setup_id=o.setup_id AND b.admission_state<>'unpublished'))`],
];

const IDENTITIES = "setup/public/identities.json";
const COIN_NETWORK_PATH = `state/${COIN_NETWORK_RECORD}`;
const COIN_LOWER_KEY = /^0x[0-9a-f]{64}$/;
const COIN_ADDRESS = /^0x[0-9a-f]{40}$/;
const coinDbPath = (network: CopiedCoinNetwork) => `state/wizard/community-coin/${network}/coin.sqlite`;
const coinKeyPath = (network: CopiedCoinNetwork) => `state/wizard/community-coin/${network}/signer.hex`;
type Account = keyof HostIdentities["addresses"];
/** Setup makes these keys once and checks them so again when a copy comes back: the
 * length, and that an account's key gives the address that the identities name. */
const KEYS = new Map<string, { length: number; account?: Account }>([
  ...["channel", "media", "speech"].map(name => [`keys/roles/${name}.bin`, { length: 32 }] as const),
  ["keys/roles/publisher.bin", { length: 32, account: "publisher" }], ["state/inputs/readback.key", { length: 64 }],
  ...(["publisher", "operator", "live-feed"] as const).map(account => [`state/inputs/${account}.hex`, { length: 66, account }] as const),
]);
function keyWhole({ length, address, lowerHex }: { length: number; address?: string; lowerHex?: boolean }, body: Buffer) {
  if (body.length !== length) return false;
  if (lowerHex && !COIN_LOWER_KEY.test(body.toString("latin1"))) return false;
  if (!address) return true;
  try { return accountAddress(length === 32 ? Buffer.from("0x" + body.toString("hex")) : body) === address; } catch { return false; }
}
/** Reads the snapshotted coin database's custody row so `signer.hex` and
 * `community_id` can be verified against the signed installation. */
function coinSnapshotMeta(snapshotPath: string, network: CopiedCoinNetwork): { communityId: string; signerAddress: string; live: boolean } {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT schema_version, network, chain_id, community_id, signer_address FROM meta WHERE one = 1")
      .get() as { schema_version?: unknown; network?: unknown; chain_id?: unknown; community_id?: unknown; signer_address?: unknown } | undefined;
    const expectedChainId = network === "main" ? 4326 : 6343;
    if (
      !row ||
      row.schema_version !== 1 ||
      row.network !== network ||
      row.chain_id !== expectedChainId ||
      typeof row.community_id !== "string" || !COIN_LOWER_KEY.test(row.community_id) ||
      typeof row.signer_address !== "string" || !COIN_ADDRESS.test(row.signer_address)
    ) throw new CopyRefused("copy_database_damaged", { path: coinDbPath(network) });
    const hasAttempts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='attempts'").get() !== undefined;
    const live = hasAttempts &&
      db.prepare("SELECT 1 FROM attempts WHERE json_extract(data, '$.state') = 'live' LIMIT 1").get() !== undefined;
    return { communityId: row.community_id, signerAddress: row.signer_address, live };
  } catch (error) {
    if (error instanceof CopyRefused) throw error;
    throw new CopyRefused("copy_database_damaged", { path: coinDbPath(network) });
  } finally { db.close(); }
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
const ISSUER_KEY = "keys/issuer/issuer-ed25519.pkcs8.der", ISSUER_PUBLIC = "keys/issuer/issuer-public.json";
/** A return stops when the issuer's key does not give the public key in its record. */
function checkIssuer(key: Buffer | undefined, record: Buffer | undefined) {
  let spki: unknown, derived: string | undefined;
  try { spki = JSON.parse(record!.toString("utf8")).trust.spki; } catch { /* Refused below. */ }
  if (typeof spki !== "string") throw new CopyRefused("copy_record_damaged", { path: ISSUER_PUBLIC });
  try {
    derived = createPublicKey(createPrivateKey({ key: key!, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).toString("base64");
  } catch { /* Refused below. */ }
  if (derived !== spki) throw new CopyRefused("copy_key_damaged", { path: ISSUER_KEY });
}
const REGISTRATION = "state/wizard/web2-wizard-original.json";
/** By the reading of the return itself. */
const registrationReads = (record: Buffer | undefined) => reads(() => returnedJournal(record!.toString("utf8")));
/** The objects that the community's database names and the store's index does not. */
function notIndexed(application: string, index: Set<string>, now: number) {
  const db = new DatabaseSync(application, { readOnly: true }), gone = new Set<string>();
  try {
    for (const [tables, query] of STORED) {
      if (!tables.every(table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined)) continue;
      const values: Record<string, number> = query.includes(":now") ? { now } : {};
      for (const row of db.prepare(query).iterate(values))
        if (!index.has(String(row.key))) gone.add(String(row.object));
    }
  } finally { db.close(); }
  return [...gone];
}

/** What a return reads from the community's database: the signed installation record,
 * the active upgrade record when present, the schema ledgers and both immutability triggers.
 * Also returns the signed installation's communityId when `native_application_original` verifies. */
async function installationRecordCheck(application: string): Promise<{ whole: boolean; communityId?: string }> {
  const db = new DatabaseSync(application, { readOnly: true });
  try {
    const has = (type: string, name: string) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type=? AND name=?").get(type, name) !== undefined;
    const original = db.prepare("SELECT original_digest,original_json FROM native_application_original WHERE singleton=1")
      .get() as { original_digest?: unknown; original_json?: unknown } | undefined;
    if (typeof original?.original_digest !== "string" || typeof original.original_json !== "string") return { whole: false };
    const parsed = await web2NativeOriginal(original.original_json);
    if (original.original_digest !== nativeDigest(parsed) || original.original_json !== nativeCanonical(parsed)) return { whole: false };
    const communityId = parsed.record.body.draft.enrollment.communityId.toLowerCase();
    if (has("table", "_pirate_web2_active_release")) {
      const active = db.prepare("SELECT original_digest,generation,upgrade_digest,release_sha256,upgrade_json FROM _pirate_web2_active_release WHERE singleton=1")
        .get() as { original_digest?: unknown; generation?: unknown; upgrade_digest?: unknown; release_sha256?: unknown; upgrade_json?: unknown } | undefined;
      if (active?.original_digest !== original.original_digest || typeof active.upgrade_json !== "string") return { whole: false, communityId };
      const upgraded = await web2NativeUpgrade(active.upgrade_json, original.original_json);
      if (active.generation !== upgraded.upgrade.record.body.generation ||
        active.upgrade_digest !== upgraded.upgradeDigest ||
        active.release_sha256 !== upgraded.upgrade.releaseSha256 ||
        active.upgrade_json !== nativeCanonical(upgraded.upgrade)) return { whole: false, communityId };
    }
    if (!has("table", "_pirate_linux_migrations") || !has("table", "_pirate_web2_schema")) return { whole: false, communityId };
    const migrations = db.prepare("SELECT count(*) AS count FROM _pirate_linux_migrations").get() as { count?: number } | undefined;
    const schema = db.prepare("SELECT manifest_sha256 FROM _pirate_web2_schema WHERE singleton=1").get() as { manifest_sha256?: unknown } | undefined;
    if (!migrations?.count || typeof schema?.manifest_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(schema.manifest_sha256)) return { whole: false, communityId };
    return { whole: ["native_original_no_update", "native_business_no_update"].every(name => has("trigger", name)), communityId };
  } catch { return { whole: false }; } finally { db.close(); }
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
function blobs(db: DatabaseSync) {
  const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;
  const rows = [
    ...has("_mf_objects") ? db.prepare("SELECT blob_id AS id, key, size, etag AS md5 FROM _mf_objects WHERE blob_id IS NOT NULL").all() : [],
    ...has("_mf_multipart_parts") ? db.prepare("SELECT blob_id AS id, coalesce(key, upload_id) AS key, size, checksum_md5 AS md5 FROM _mf_multipart_parts LEFT JOIN _mf_multipart_uploads USING(upload_id)").all() : [],
  ].map(row => [String(row.id), { object: String(row.key), size: Number(row.size), md5: String(row.md5) }] as const);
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
  policy: { keys: string[]; tokens: string[]; drawing?: { key: string; wallet: string }; handshake?: { name: string; key: string; certificate: string } };
  /** Without it the files that must fit the site's configuration are only read by themselves. */
  about?: CopiedSite;
  /** The setup record that only root can read. */
  steps: Buffer;
  readSpace?: ReadFilesystemSpace;
}) {
  const { state, keys, setup } = input, work = join(state, copyWork());
  await privateDirectory(state);
  await privateDirectory(keys);
  await clearCopyWork(state);
  await refuseUnfinished(state);
  const tokens = new Set(input.policy.tokens), removed: { path: string; reason: string }[] = [];

  /** What is there now. The site can add a store or its first media at any time. */
  async function scan() {
    const wantedKeys = new Set(input.policy.keys);
    const databases: Source[] = [], files: Source[] = [], blobFolders: string[] = [], leftOut: { path: string; reason: string }[] = [];
    async function visit(root: CopyRoot, top: string, inside = "") {
      for (const entry of await readdir(join(top, inside), { withFileTypes: true })) {
        const below = inside + entry.name, path = join(top, below), name = `${root}/${below}`;
        const taken = (patterns: RegExp[]) => patterns.some(pattern => pattern.test(below));
        const isDatabase = (at: string) => root === "state" && DATABASES.some(pattern => pattern.test(at));
        const reason = tokens.has(path) ? "token" : leftOutReason(root, below);
        if (name === STEPS || path === work) continue; // The caller read the first. The second is this copy's own.
        if (reason) leftOut.push({ path: name, reason });
        else if (entry.isDirectory() && await notOurs(root, below, path)) leftOut.push({ path: name, reason: NOT_OURS });
        else if (entry.isDirectory()) {
          // The index says which of these belong to an object. See below.
          if (entry.name === "blobs" && name.startsWith(`state/${OBJECTS}/`)) blobFolders.push(path);
          else await visit(root, top, below + "/");
        } else if (!entry.isFile()) leftOut.push({ path: name, reason: entry.isSymbolicLink() ? "link" : "socket or device" });
        else if (isDatabase(below)) databases.push({ path, name });
        else if (isDatabase(below.replace(/-(wal|shm|journal)$/, ""))) continue; // Part of the database beside it.
        else if (wantedKeys.delete(path) || taken(FILES[root])) files.push({ path, name });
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
    for (const net of COIN_NETWORKS) {
      const hasDb = databases.some(row => row.name === coinDbPath(net));
      const hasKey = files.some(row => row.name === coinKeyPath(net));
      if (hasDb && !hasKey) throw new CopyRefused("copy_key_missing", { path: coinKeyPath(net) });
      if (hasKey && !hasDb) throw new CopyRefused("copy_database_missing", { path: coinDbPath(net) });
    }
    // Pin the coin database after the site's D1 database in holdMoment so a receipt confirmed
    // between the two snapshots is present in coin.sqlite rather than missing from both.
    if (databases.some(row => COIN_DATABASE_PATTERN.test(row.name))) {
      const siteDbs = databases.filter(row => !COIN_DATABASE_PATTERN.test(row.name));
      const coinDbs = databases.filter(row => COIN_DATABASE_PATTERN.test(row.name));
      databases.splice(0, databases.length, ...siteDbs, ...coinDbs);
    }
    return { databases, files, blobFolders, leftOut };
  }

  async function room() {
    const needed = copyNeeds(await databaseBytes(state));
    const { free } = await (input.readSpace ?? readFilesystemSpace)(state);
    if (free < needed) throw new CopyRefused("copy_space_insufficient", { freeBytes: free, neededBytes: needed });
  }
  await scan();
  await room();
  const identities = await hostIdentities(setup), { addresses } = identities;

  const writer = copyWriter(input.out, input.site, input.publicKey);
  let count = 0;
  const { handshake, drawing } = input.policy;
  /** Names and paths of keys that are compared with another file, and their bytes as they went into the copy. */
  const compared = new Set([...TOGETHER, ISSUER_KEY, ISSUER_PUBLIC, REGISTRATION, COIN_NETWORK_PATH, handshake?.key, handshake?.certificate]), bytes = new Map<string | undefined, Buffer>();
  const coinSigners = new Map<string, string>();
  const coinLiveSigners: string[] = [];
  let coinMainLive = false;
  let attended = false;
  const unread = new Set<string>();
  const add = (name: string, file: FileHandle, hash?: Hash) => reading(file, async (length, content) => {
    await writer.file(name, length, hash ? (async function* () {
      for await (const part of content) { hash.update(part); yield part; }
    })() : content);
    count++;
  });
  const digests = new Map<string, string>();
  async function addBlob(id: string, { name, file }: { name: string; file: FileHandle }) {
    const hash = createHash("md5");
    await add(name, file, hash);
    digests.set(id, hash.digest("hex"));
    copied.add(id);
  }
  /** A small file that the site writes in place can change while it is read. */
  async function addFile(name: string, path: string) {
    const known = KEYS.get(name);
    const coinSigner = coinSigners.get(name);
    const key = known ? { length: known.length, address: known.account && addresses[known.account] }
      : path === drawing?.key ? { length: 66, address: drawing.wallet.toLowerCase() }
      : coinSigner ? { length: 66, address: coinSigner, lowerHex: true } : undefined;
    if (!key && (await size(path)) > 16 * 1024 ** 2) return add(name, await openSource(path));
    for (let attempt = 1; ; attempt++) {
      let body: Buffer;
      try {
        body = await reading(await openSource(path), async (_, content) => {
          const parts: Buffer[] = [];
          for await (const part of content) parts.push(part);
          return Buffer.concat(parts);
        });
      } catch (error) {
        if (absent(error) && (NEEDED_KEYS.includes(name) || input.policy.keys.includes(path) || COIN_KEY_PATTERN.test(name)))
          throw new CopyRefused("copy_key_missing", { path: name });
        if (absent(error) && NEEDED_RECORDS.some(([, pattern]) => pattern.test(name))) throw new CopyRefused("copy_record_missing", { path: name });
        if (absent(error)) { removed.push({ path: name, reason: REMOVED }); return; }
        if (attempt === 5 || (error as Error).message !== "copy_source_changed") throw error;
        continue;
      }
      // The Wizard makes some of its records empty and writes them right after.
      if (!body.length && attempt < 5 && name.startsWith("state/wizard/")) { await pause(250); continue; }
      if (key && !keyWhole(key, body)) {
        if (COIN_KEY_PATTERN.test(name)) body.fill(0);
        throw new CopyRefused("copy_key_damaged", { path: name });
      }
      for (const id of [name, path]) if (compared.has(id) || ENS_ADMISSION.test(id)) bytes.set(id, body);
      if (READ_ALONE.some(([pattern, read]) => pattern.test(name) && !reads(() => read(body, identities)))) unread.add(name);
      if (AGENT.test(name)) attended ||= asksForApproval(body);
      await writer.file(name, body.length, [body]);
      if (COIN_KEY_PATTERN.test(name)) body.fill(0);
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
      const { databases, files, blobFolders, leftOut } = await scan();
      if (round > 1) await room();
      const { held, release } = holdMoment(databases);
      let named: Map<string, { object: string; size: number; md5: string }>, stored: Set<string>;
      try {
        named = new Map(held.filter(row => row.name.startsWith(`state/${OBJECTS}/`)).flatMap(row => blobs(row.db)));
        const wanted = [...named.keys()].filter(id => !copied.has(id) && !lost(id));
        if (round === 1 || wanted.length > FEW) {
          release();
          for (const id of wanted) {
            const blob = await openBlob(blobFolders, id);
            if (blob) await addBlob(id, blob); else missed(id);
          }
          continue;
        }
        // A store that the site made since the scan is not held, and nothing here would name its objects.
        if ((await scan()).databases.some(row => !databases.some(one => one.path === row.path))) continue;
        // The one moment. What the site removes from here on stays readable.
        for (const id of wanted) {
          const blob = await openBlob(blobFolders, id);
          if (blob) late.push({ id, ...blob }); else missed(id);
        }
        if (late.length < wanted.filter(id => !lost(id)).length) { await closeLate(); continue; }
        stored = new Set(held.filter(row => row.name.startsWith(`state/${OBJECTS}/`)).flatMap(row => objectKeys(row.db)));
        for (const [number, { db }] of held.entries()) await snapshotDatabase(db, join(work, String(number)));
      } finally { release(); }
      const application = [...databases.entries()].filter(([number, row]) => finishSnapshot(row.name, join(work, String(number))));
      if (application.length !== 1) throw new CopyRefused("copy_community_database_not_one", { found: application.map(([, row]) => row.name) });
      const appCopy = join(work, String(application[0]![0]));
      // Without the disk of the media the store makes a new index at the first request, and
      // the site soon fills it again. Only the community's own rows say what was in the old one.
      const unnamed = notIndexed(appCopy, stored, Date.now());
      const { whole: recordWhole, communityId: installationCommunityId } = await installationRecordCheck(appCopy);
      coinSigners.clear();
      coinLiveSigners.length = 0;
      coinMainLive = false;
      for (const [number, row] of databases.entries()) {
        const match = COIN_DATABASE_PATTERN.exec(row.name);
        if (!match) continue;
        const net = match[1] as CopiedCoinNetwork;
        const meta = coinSnapshotMeta(join(work, String(number)), net);
        if (!installationCommunityId || meta.communityId !== installationCommunityId) {
          throw new CopyRefused("copy_coin_community_mismatch", { path: coinDbPath(net) });
        }
        coinSigners.set(coinKeyPath(net), meta.signerAddress);
        if (meta.live) coinLiveSigners.push(meta.signerAddress);
        if (net === "main" && meta.live) coinMainLive = true;
      }
      const indexGone = !databases.some(row => row.name.startsWith(`state/${OBJECTS}/`)) && (blobFolders.length > 0 || unnamed.length > 0);

      await writer.file(STEPS, input.steps.length, [input.steps]); count++;
      for (const row of files) await addFile(row.name, row.path);
      checkIssuer(bytes.get(ISSUER_KEY), bytes.get(ISSUER_PUBLIC));
      for (const [number, row] of databases.entries()) {
        const copy = join(work, String(number));
        await add(row.name, await openSource(copy));
        await removeSlowly(copy);
      }
      for (let blob; (blob = late.shift());) await addBlob(blob.id, blob);
      await refuseUnfinished(state); // One can have begun without the lock of setup.
      // A damaged file is copied as it is, because it is all there is.
      const notComplete = [...new Map([...named].flatMap(([id, { object, size: length, md5 }]): [string, string][] =>
        lost(id) ? [[object, "its file is missing on the server"]]
          : lengths.get(id) !== length ? [[object, "its file has another length than the index says"]]
          : /^[0-9a-f]{32}$/.test(md5) && digests.get(id) !== md5 ? [[object, "its file has other content than the index says"]] : []))]
        .map(([object, reason]) => ({ object, reason }));
      if (indexGone) notComplete.push({ object: `state/${OBJECTS}`, reason: "the index of all media is missing on the server" });
      for (const object of unnamed) notComplete.push({ object, reason: "the site's index of media does not name it" });
      const media = notComplete.length;
      const renewed = files.some(row => row.name.startsWith("state/") && RENEWED.test(row.name.slice("state/".length)));
      if (renewed)
        notComplete.push({ object: "publishing permission", reason: "it was renewed, and a return cannot bring such a site back yet" });
      const there = (name: string) => files.some(row => row.name === name) && !removed.some(row => row.path === name);
      // Only an approved site that setup made has the proof. A request alone still waits for the owner.
      if (attended && there(APPROVED_INPUTS) || there(NEEDED_TO_POST[2]!)) for (const object of [APPROVED_INPUTS, ...NEEDED_TO_POST]) if (!there(object))
        notComplete.push({ object, reason: "it is missing on the server, and nobody can post without it" });
      if (!recordWhole)
        notComplete.push({ object: application[0]![1].name, reason: "the record of the installation is missing or damaged, and a return stops without it" });
      if (!registrationReads(bytes.get(REGISTRATION)))
        notComplete.push({ object: REGISTRATION, reason: "it is damaged or names no finished registration, and a return stops without one" });
      for (const object of unread) notComplete.push({ object, reason: "it is damaged, and a return stops with it" });
      const { damaged, unchecked, nameless } = await damagedTogether(bytes, work, identities, input.about, renewed);
      for (const object of damaged)
        if (!notComplete.some(row => row.object === object))
          notComplete.push({ object, reason: "it is damaged, and a site that comes back would not start or could not post with it" });
      for (const object of unchecked) notComplete.push({ object, reason: "it could not be checked, so pull again" });
      if (nameless) notComplete.push({ object: nameless, reason: "it is missing or damaged, and a return cannot bring the .eth name back with its key" });
      if (coinMainLive) {
        const choice = bytes.get(COIN_NETWORK_PATH);
        let choosesMain = false;
        if (choice) try { choosesMain = readCopiedCoinNetwork(choice.toString("utf8")).network === "main"; } catch { /* Already listed via READ_ALONE. */ }
        if (!choosesMain && !notComplete.some(row => row.object === COIN_NETWORK_PATH))
          notComplete.push({ object: COIN_NETWORK_PATH, reason: "it does not name the main network where the coin is live, so a return would not open it" });
      }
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
      // Also in the copy itself, because nobody may have read the answer of this run.
      const report = { notComplete, leftOut: [...leftOut, ...removed] }, text = Buffer.from(JSON.stringify(report));
      await writer.file(REPORT, text.length, [text]); count++;
      // The machine that pulls reads a short answer, in which no list of media hides a file
      // that the site needs. The copy has the whole lists.
      const first = notComplete.length > ANSWERED ? [...notComplete.slice(media), ...notComplete.slice(0, media)] : notComplete;
      const more = Object.fromEntries(Object.entries(report).filter(([, rows]) => rows.length > ANSWERED).map(([list, rows]) => [list, rows.length]));
      const finished = await writer.finish({ files: count, databases: databases.length, objects: copied.size,
        notComplete: first.slice(0, ANSWERED), leftOut: report.leftOut.slice(0, ANSWERED), ...(Object.keys(more).length ? { all: more } : {}) });
      if (!notComplete.length) await recordCompleteCopy(state, finished.createdAt, undefined, coinLiveSigners).catch(() => {});
      return finished;
    }
  } finally {
    await closeLate();
    await removeCopyWork(work);
  }
}
