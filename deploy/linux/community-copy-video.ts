import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bytes32, canonical, hashJson } from "../../packages/community/common.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import type { PinIntent } from "../../packages/community/ipfs.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import type { MediaRecord } from "../../packages/community-media/contracts.ts";
import { videoPinScope, type VideoPinSite } from "../../packages/community-media/video-pin.ts";
import { pinOperationId } from "../../packages/release/artifacts.ts";
import { returnedFilesSchema } from "./community-video-pins.ts";

export const PIN_JOURNAL = "wizard/community-pin-journal/pin-journal.sqlite";
const has = (db: DatabaseSync, table: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
function hasColumns(db: DatabaseSync, table: string, ...required: string[]) {
  if (!has(db, table)) return false;
  const names = new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(row => row.name));
  return required.every(name => names.has(name));
}

interface Purchase {
  id: string;
  grant: string;
  role: string;
  source: string;
  intent?: PinIntent;
  address?: string;
  active: boolean;
  withdrawn?: boolean;
  postKept?: boolean;
  postRemoved?: boolean;
  publishing?: boolean;
}

// Older snapshots may lack the link from a job to its published post.
// Without positive proof of withdrawal, keep checking every purchase.
function songWithdrawals(db: DatabaseSync, communityId: string) {
  if (!hasColumns(db, "publication_jobs", "submission_id") ||
      !hasColumns(db, "media_submissions", "submission_id", "post_id", "upload_state") ||
      !hasColumns(db, "external_operations", "job_id", "step", "status", "request_json") ||
      !hasColumns(db, "karaoke_state", "key", "value")) return () => false;
  const change = db.prepare(`SELECT s.post_id,o.request_json,k.value FROM publication_jobs j
    JOIN media_submissions s ON s.submission_id=j.submission_id AND s.upload_state='sealed'
    JOIN external_operations o ON o.job_id=j.job_id AND o.step='publication' AND o.status='confirmed'
    JOIN karaoke_state k ON k.key=?||s.post_id
    WHERE j.job_id=? AND j.job_id='publication:'||s.submission_id AND json_extract(j.authority_json,'$.communityId')=?`);
  return (job: string) => {
    const row = change.get(`publicSong:${communityId}:`, job, communityId);
    if (!row) return false;
    try {
      const { publication } = JSON.parse(String(row.request_json));
      const { withdrawnAt } = JSON.parse(String(row.value));
      return publication.communityId === communityId && publication.postId === bytes32(row.post_id) &&
        Number.isSafeInteger(withdrawnAt) && withdrawnAt > 0;
    } catch { return false; }
  };
}

// Include records before their first purchase. Operation IDs are stable across
// a change of key. The application can have a receipt before job progress.
function* purchases(db: DatabaseSync, config: VideoPinSite): Generator<Purchase> {
  if (has(db, "publication_jobs")) {
    const withdrawnSong = songWithdrawals(db, config.communityId);
    const receipts = hasColumns(db, "external_operations", "job_id", "step", "result_json") &&
      db.prepare("SELECT result_json FROM external_operations WHERE job_id=? AND step=?");
    for (const row of db.prepare(`SELECT job_id,phase,progress_json,json_extract(authority_json,'$.execution.ownerScope') AS owner,
      json_extract(authority_json,'$.execution.pinOrigin') AS local FROM publication_jobs`).iterate()) {
      const source = String(row.job_id), grant = hashJson({ owner: row.owner, jobId: source });
      const progress = JSON.parse(String(row.progress_json));
      const withdrawn = row.phase === "published" && withdrawnSong(source);
      for (const [step, role] of [["pin_audio", "audio"], ["pin_lyrics", "lyrics"], ["pin_manifest", "post_manifest"]] as const) {
        const saved = receipts && receipts.get(source, step)?.result_json;
        const receipt = saved ? JSON.parse(String(saved)).pin : undefined;
        const pin = progress[step]?.pin ?? receipt;
        if (row.local && (!row.owner || (!pin && row.phase === "published"))) throw Error("missing_song_intent");
        for (const file of receipt && receipt.uri !== pin.uri ? [pin, receipt] : [pin]) {
          const intent = file && { uri: ipfsUri(file.uri), sha256: file.sha256, byteLength: file.byteLength, mediaType: file.mediaType };
          yield { id: pinOperationId(grant, role), grant, role, source, intent, withdrawn,
            active: !!row.local && row.phase !== "failed" && !withdrawn };
        }
      }
    }
  }
  if (!has(db, "community_media")) return;
  for (const row of db.prepare("SELECT state,body FROM community_media").iterate()) {
    const record = JSON.parse(String(row.body)) as MediaRecord, post = record.videoPost;
    if (!post && !record.id) continue;
    if (post && (!post.video || !post.manifest)) throw Error("missing_video_intent");
    const source = post ? bytes32(post.postId) : hashJson({
      schema: "pirate.video-id/1", communityId: config.communityId, mediaId: record.id,
    });
    for (const hide of [post?.hide, ...(post?.hideHistory ?? []).map(entry => entry.operation)]) {
      if (!hide?.request_json) continue;
      const address = ipfsUri(JSON.parse(hide.request_json).publication.manifestURI);
      yield { id: hashJson(videoPinScope(config, source, "hidden")), grant: "", role: "hidden", source, address, active: false };
    }
    for (const role of ["video", "manifest", "hidden"] as const) {
      const scope = videoPinScope(config, source, role);
      yield { id: hashJson(scope), grant: hashJson({ ...scope, role: "video-post" }), role, source,
        intent: role === "hidden" ? undefined : post?.[role], withdrawn: row.state === "withdrawn",
        postRemoved: post?.removed,
        postKept: post?.kept === "community_return" && !post.removed,
        publishing: row.state === "publishing" && !post?.operation && !post?.transactionHash,
        active: !["withdrawn", "revoked", "expired"].includes(String(row.state)) };
    }
  }
}

/** Use the same proof at copy time and at placement. A returned doubt from
 * ordinary settlement can be reconciled. A missing published purchase cannot
 * be reconstructed by a later row that happens to look confirmed. */
function confirmedPurchases(pins: DatabaseSync, installationId: string) {
  if (!has(pins, "pin_installation") || !has(pins, "funded_pins") || !has(pins, "pin_credentials") ||
    pins.prepare("SELECT installation_id FROM pin_installation WHERE id=1").get()?.installation_id !== installationId)
    return () => false;
  const find = pins.prepare(`SELECT f.intent_json,f.grant_hash,f.result_json,c.generation
    FROM funded_pins f JOIN pin_credentials c USING(operation_id)
    WHERE f.operation_id=? AND f.state='confirmed'`);
  const removal = has(pins, "video_pin_removals") && pins.prepare("SELECT 1 FROM video_pin_removals WHERE operation_id=?");
  return ({ id, grant, intent }: Purchase) => {
    if (removal && removal.get(id)) return false;
    const pin = find.get(id);
    if (!pin || pin.intent_json !== canonical(intent) || pin.grant_hash !== grant ||
      typeof pin.generation !== "number" || !Number.isSafeInteger(pin.generation) || pin.generation < 1 ||
      typeof pin.result_json !== "string") return false;
    try {
      const { retained, gateway, verifiedAt, ...stored } = JSON.parse(pin.result_json);
      return retained === true && canonical(stored) === pin.intent_json;
    } catch { return false; }
  };
}

// A row without an application reference can still identify a file. Keep
// each readable address even when the other half of the row is damaged.
function scanPurchases(pins: DatabaseSync, save?: (id: string, uri: string) => void) {
  const damaged = new Set<string>();
  if (!has(pins, "funded_pins")) return damaged;
  for (const row of pins.prepare("SELECT * FROM funded_pins").iterate()) {
    const id = String(row.operation_id);
    for (const json of [row.intent_json, ...(row.result_json == null ? [] : [row.result_json])]) {
      let uri: string;
      try { uri = ipfsUri(JSON.parse(String(json)).uri); }
      catch { damaged.add(id); continue; }
      save?.(id, uri);
    }
  }
  return damaged;
}

/** Both paths are private SQLite snapshots. Never start the executor here:
 * it would initialize a missing journal or fill in its installation ID. */
export function publishedPinReport(application: string, journal: string | undefined, installationId: string, config: VideoPinSite, limit: number) {
  const db = new DatabaseSync(application, { readOnly: true });
  let pins: DatabaseSync | undefined;
  const carried = new Set<string>(), songs = new Set<string>(), missing = new Map<string, string>();
  try {
    pins = journal ? new DatabaseSync(journal, { readOnly: true }) : undefined;
    const confirmed = pins && confirmedPurchases(pins, installationId);
    if (pins && has(pins, "pin_returned_files")) {
      for (const row of pins.prepare("SELECT operation_id,role FROM pin_returned_files WHERE lost=1").iterate()) {
        carried.add(String(row.operation_id));
        if (row.role !== "video" && row.role !== "manifest") songs.add(String(row.operation_id));
      }
    }
    for (const purchase of purchases(db, config)) {
      if (!purchase.active || !purchase.intent || carried.has(purchase.id) || confirmed?.(purchase)) continue;
      const { role } = purchase;
      missing.set(purchase.id, role === "video" ? role : role === "manifest" ? "video manifest" : "song " + role);
    }
    // One warning per journal, one name per lost operation. The archive
    // keeps all the names even if the short answer has to truncate them.
    const damage = pins && scanPurchases(pins).size ? "Storage inventory includes unreadable purchases" : undefined;
    const losses = [...missing].map(([id, role]) => `${role} purchase ${id}`);
    const prefix = `Community media lacks storage records (new losses: ${losses.length}) for `;
    return {
      carried: carried.size - songs.size, carriedSongs: songs.size,
      problem: losses.length ? prefix + losses.join(", ") + (damage ? ". " + damage : "") : damage,
      short: losses.length > limit ? prefix + losses.slice(0, limit).join(", ") + " (full list in the copy)" : undefined,
    };
  } catch {
    return { carried: carried.size - songs.size, carriedSongs: songs.size, problem: "Published media storage records could not be checked" };
  } finally { pins?.close(); db.close(); }
}

/** One transaction under the placement guard, before identities and the
 * finished marker. Replaying it can only extend an earlier inventory. */
export async function saveReturnedPins(state: string, names: string[]) {
  const file = join(state, PIN_JOURNAL);
  await mkdir(dirname(file), { mode: 0o700, recursive: true });
  await (await open(file, "a", 0o600)).close();
  const pins = new DatabaseSync(file);
  try {
    const missingKept = has(pins, "pin_returned_files") && !has(pins, "pin_removals_impossible");
    pins.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS pin_returned_doubt(operation_id TEXT PRIMARY KEY);
      ${returnedFilesSchema}`);
    const save = pins.prepare(`INSERT INTO pin_returned_files(operation_id,uri,source,role,intent,lost,withdrawn)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(operation_id,uri) DO UPDATE SET
      source=excluded.source, role=excluded.role, intent=excluded.intent,
      lost=max(lost,excluded.lost), withdrawn=max(withdrawn,excluded.withdrawn)`);
    // Keep an established video identity across placements. Only a bare
    // purchase or the same post and role may acquire a missing intent.
    const dispute = pins.prepare(`UPDATE pin_returned_files
      SET lost=1, withdrawn=max(withdrawn,?), intent=coalesce(intent,?)
      WHERE operation_id=? AND uri=?
        AND NOT (role='purchase' AND source=operation_id AND intent IS NULL)
        AND (source<>? OR role<>? OR (intent IS NOT NULL AND intent<>?))`);
    const disableReadback = pins.prepare("DELETE FROM pin_returned_readbacks WHERE operation_id=?");
    const doubt = pins.prepare("INSERT OR IGNORE INTO pin_returned_doubt VALUES(?)");
    const incomplete = () => save.run("*", "", "", "", null, 0, 0);
    if (missingKept || (names.includes("returned/placed.json") &&
      !pins.prepare("SELECT 1 FROM pin_returned_files WHERE operation_id='!'").get())) incomplete();
    const outcomes = pins.prepare(`SELECT count(*) AS completed, count(k.operation_id) AS kept
      FROM video_pin_removals r LEFT JOIN pin_removals_impossible k USING(operation_id)
      WHERE r.operation_id IN (?,?) AND r.completed=1`);
    const ambiguous = pins.prepare(`SELECT 1 FROM video_pin_removals r
      LEFT JOIN pin_removals_impossible k USING(operation_id)
      LEFT JOIN video_pin_removed d USING(operation_id)
      WHERE r.operation_id=? AND r.completed=1 AND k.operation_id IS NULL AND d.intent IS NOT ?`);
    const kept = pins.prepare("INSERT OR IGNORE INTO pin_removals_impossible VALUES(?)");
    const closed = pins.prepare("INSERT OR IGNORE INTO video_pin_removals(operation_id,completed) VALUES(?,1)");
    // A later row cannot turn an earlier missing purchase into a dispatch.
    const capture = ["pin_installation", "funded_pins", "pin_credentials", "pin_storage_buckets", "pin_adds_sent", "video_pin_removals"]
      .every(table => has(pins, table)) && pins.prepare(`INSERT OR IGNORE INTO pin_returned_readbacks
      SELECT operation_id,request_hash,generation,bucket,sent_at,provider_receipt_json FROM funded_pins
      JOIN pin_credentials USING(operation_id) JOIN pin_storage_buckets USING(operation_id) JOIN pin_adds_sent USING(operation_id)
      WHERE operation_id=? AND grant_hash=? AND intent_json=? AND state IN ('running','uncertain')
        AND result_json IS NULL AND generation>0 AND bucket IS NOT NULL AND sent_at>0
        AND EXISTS(SELECT 1 FROM pin_installation WHERE id=1 AND installation_id=?)
        AND NOT EXISTS(SELECT 1 FROM video_pin_removals WHERE operation_id=funded_pins.operation_id)
        AND NOT EXISTS(SELECT 1 FROM pin_returned_files WHERE operation_id=funded_pins.operation_id AND lost=1)`);
    save.run("!", "", "", "", null, 0, 0);
    for (const name of names) {
      if (!name.startsWith("data/db/") || !name.endsWith(".sqlite") || (await lstat(join(state, name))).size < 512) continue;
      const db = new DatabaseSync(join(state, name), { readOnly: true });
      try {
        if (!has(db, "community_media") && !has(db, "publication_jobs")) continue;
        const original = db.prepare("SELECT original_json FROM native_application_original WHERE singleton=1").get();
        const { record } = await web2NativeOriginal(String(original?.original_json));
        const confirmed = confirmedPurchases(pins, record.body.installationId);
        for (const item of purchases(db, record.body.draft.configuration)) {
          const { id, source, role, intent } = item;
          // A kept summary needs two completions and at least one kept file.
          // Check each remaining completion against its own intent below.
          if (item.postKept && role === "video") {
            const manifest = hashJson(videoPinScope(record.body.draft.configuration, source, "manifest"));
            const pair = outcomes.get(id, manifest);
            if (pair?.completed !== 2 || !pair.kept) {
              incomplete();
              // Only a missing completion needs a synthetic keep here.
              // Existing completions still have their own evidence below.
              for (const operation of [id, manifest])
                if (closed.run(operation).changes) kept.run(operation);
            }
          }
          // A completed bit alone cannot distinguish an old mixed withdrawal
          // from a lost kept marker, even before the hide saves its summary.
          if (!item.active && !item.postRemoved && intent && (role === "video" || role === "manifest") &&
            ambiguous.get(id, canonical(intent))) {
            incomplete();
            kept.run(id);
          }
          if (intent && (role === "video" || role === "manifest") &&
            dispute.run(Number(!!item.withdrawn), canonical(intent), id, ipfsUri(intent.uri), source, role, canonical(intent)).changes) {
            // Never reinstate this permission. The lost flag also prevents a
            // later matching placement from capturing the dispatch again.
            disableReadback.run(id);
            doubt.run(id);
            continue;
          }
          const lost = item.active && !!intent && !confirmed(item);
          if (lost && item.publishing && capture) capture.run(id, item.grant, canonical(intent), record.body.installationId);
          save.run(id, intent ? ipfsUri(intent.uri) : item.address ?? "", source, role, intent ? canonical(intent) : null,
            Number(lost), Number(!!item.withdrawn));
          if (lost) {
            doubt.run(id);
            if (!names.includes(PIN_JOURNAL)) incomplete();
          }
        }
      } catch { incomplete(); } finally { db.close(); }
    }
    // Keep even orphan purchases, stale rows and interrupted uploads. No
    // storage reply or later placement can narrow the set of addresses.
    const add = pins.prepare(`INSERT OR IGNORE INTO pin_returned_files(operation_id,uri,source,role)
      VALUES(?,?,?, 'purchase')`);
    const damaged = scanPurchases(pins, (id, uri) => add.run(id, uri, id));
    if (damaged.size) incomplete();
    pins.exec(`
      INSERT OR IGNORE INTO pin_removals_impossible SELECT r.operation_id FROM video_pin_removals r
        JOIN pin_returned_files f USING(operation_id) WHERE r.completed=0 OR f.lost=1;
      UPDATE video_pin_removals SET completed=1 WHERE operation_id IN (SELECT operation_id FROM pin_removals_impossible)`);
    const unknown = pins.prepare("SELECT 1 FROM pin_returned_files WHERE operation_id='*'").get();
    pins.exec("COMMIT");
    return { file, damaged, ...(unknown ? { storageWarning: "Storage inventory incomplete. File count unknown. Storage deletion disabled." } : {}) };
  } finally { pins.close(); }
}
