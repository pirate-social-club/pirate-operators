import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { bytes32, canonical, hashJson } from "../../packages/community/common.ts";
import { confirmedPost } from "../../packages/community/confirmed-post.ts";
import type { PinIntent } from "../../packages/community/ipfs.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import type { MediaRecord } from "../../packages/community-media/contracts.ts";
import { videoPinScope, type VideoPinSite } from "../../packages/community-media/video-pin.ts";
import { pinOperationId } from "../../packages/release/artifacts.ts";
import { videoRemoved } from "../../services/community-video-publication.ts";
import { returnedFilesSchema, videoHold } from "./community-video-pins.ts";

export const PIN_JOURNAL = "wizard/community-pin-journal/pin-journal.sqlite";
const has = (db: DatabaseSync, table: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);

interface Purchase {
  id: string;
  grant: string;
  role: string;
  intent: PinIntent;
  visible: boolean;
  song: boolean;
}

/** Local song purchases use the scope saved with the job, even after a grant
 * change. A confirmed post can still be waiting for its catalog entry. */
function* purchases(db: DatabaseSync, config: VideoPinSite): Generator<Purchase> {
  if (has(db, "publication_jobs")) {
    const posted = has(db, "external_operations") ? " OR " + confirmedPost("j") : "";
    for (const row of db.prepare(`SELECT job_id,progress_json,json_extract(authority_json,'$.execution.ownerScope') AS owner
      FROM publication_jobs j WHERE json_extract(authority_json,'$.execution.pinOrigin') IS NOT NULL
      AND (phase='published'${posted})`).iterate()) {
      const grant = hashJson({ owner: row.owner, jobId: row.job_id });
      const progress = JSON.parse(String(row.progress_json)) as Record<string, { pin: PinIntent }>;
      for (const [step, role] of [["pin_audio", "audio"], ["pin_lyrics", "lyrics"], ["pin_manifest", "post_manifest"]] as const) {
        const { uri, sha256, byteLength, mediaType } = progress[step]!.pin;
        yield { id: pinOperationId(grant, role), grant, role, intent: { uri, sha256, byteLength, mediaType }, visible: true, song: true };
      }
    }
  }
  // The video intents predate the first upload. Keep both obligations through
  // withdrawal until the eraser says it has finished.
  if (!has(db, "community_media")) return;
  for (const row of db.prepare("SELECT state,body FROM community_media WHERE json_extract(body,'$.videoPost') IS NOT NULL").iterate()) {
    const record = JSON.parse(String(row.body)) as MediaRecord, post = record.videoPost!;
    if (!post.operation && !post.transactionHash && row.state !== "ready") continue;
    if (["withdrawn", "revoked", "expired"].includes(String(row.state)) && videoRemoved(record)) continue;
    for (const role of ["video", "manifest"] as const) {
      const scope = videoPinScope(config, bytes32(post.postId), role);
      yield { id: hashJson(scope), grant: hashJson({ ...scope, role: "video-post" }), role,
        intent: post[role], visible: row.state === "ready", song: false };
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
  const held = has(pins, "pin_returned_doubt") && pins.prepare("SELECT 1 FROM pin_returned_doubt WHERE operation_id=?");
  const removal = has(pins, "video_pin_removals") && pins.prepare("SELECT 1 FROM video_pin_removals WHERE operation_id=?");
  return ({ id, grant, intent, visible }: Purchase) => {
    if (visible && removal && removal.get(id)) return false;
    if (held && held.get(videoHold.purchase + id)) return false;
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

/** Both paths are private SQLite snapshots. Never start the executor here:
 * it would initialize a missing journal or fill in its installation ID. */
export function publishedPinReport(application: string, journal: string | undefined, installationId: string, config: VideoPinSite, limit: number) {
  const db = new DatabaseSync(application, { readOnly: true });
  let pins: DatabaseSync | undefined;
  const carried = new Set<string>(), songs = new Set<string>(), missing = new Map<string, string>();
  try {
    pins = journal ? new DatabaseSync(journal, { readOnly: true }) : undefined;
    const confirmed = pins && confirmedPurchases(pins, installationId);
    // A hold remains a responsibility even when a later application snapshot
    // no longer lists the post. Only the purchase key names an operation.
    if (pins && has(pins, "pin_returned_doubt")) {
      for (const row of pins.prepare("SELECT operation_id FROM pin_returned_doubt WHERE operation_id GLOB ?").iterate(videoHold.purchase + "*"))
        carried.add(String(row.operation_id).slice(videoHold.purchase.length));
    }
    if (pins && has(pins, "pin_returned_files")) {
      for (const row of pins.prepare("SELECT operation_id FROM pin_returned_files WHERE song=1").iterate())
        if (carried.has(String(row.operation_id))) songs.add(String(row.operation_id));
    }
    for (const purchase of purchases(db, config)) {
      if (carried.has(purchase.id) || confirmed?.(purchase)) continue;
      missing.set(purchase.id, purchase.song ? "song " + purchase.role : purchase.role === "manifest" ? "video manifest" : "video");
    }
    // One warning per journal, one name per lost operation. The archive
    // keeps all the names even if the short answer has to truncate them.
    const losses = [...missing].map(([id, role]) => `${role} purchase ${id}`);
    const prefix = `Published media lacks storage records (new losses: ${losses.length}) for `;
    return {
      carried: carried.size - songs.size, carriedSongs: songs.size,
      problem: losses.length ? prefix + losses.join(", ") : undefined,
      short: losses.length > limit ? prefix + losses.slice(0, limit).join(", ") + " (full list in the copy)" : undefined,
    };
  } catch {
    return { carried: carried.size - songs.size, carriedSongs: songs.size, problem: "Published media storage records could not be checked" };
  } finally { pins?.close(); db.close(); }
}

/** Before placement finishes, preserve the missing operation IDs in the same
 * doubt journal as other interrupted purchases. Never supply a credential,
 * purchase, settlement or removal on the lost site's behalf. */
export async function keepMissingPublishedPins(state: string, names: string[]) {
  const file = join(state, PIN_JOURNAL);
  let pins: DatabaseSync | undefined;
  let remember: StatementSync | undefined, protect: StatementSync | undefined;
  try {
    for (const name of names) {
      if (!name.startsWith("data/db/") || !name.endsWith(".sqlite")) continue;
      const path = join(state, name);
      if ((await lstat(path)).size < 512) continue; // Less than one SQLite page.
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (!has(db, "native_application_original") || (!has(db, "community_media") && !has(db, "publication_jobs"))) continue;
        const original = db.prepare("SELECT original_json FROM native_application_original WHERE singleton=1").get();
        const { record } = await web2NativeOriginal(String(original?.original_json));
        let confirmed: ReturnType<typeof confirmedPurchases> | undefined;
        for (const purchase of purchases(db, record.body.draft.configuration)) {
          if (!pins) {
            if (!names.includes(PIN_JOURNAL)) {
              await mkdir(dirname(file), { mode: 0o700, recursive: true });
              const created = await open(file, "a", 0o600);
              await created.close();
            }
            pins = new DatabaseSync(file);
            pins.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
          }
          confirmed ??= confirmedPurchases(pins, record.body.installationId);
          if (confirmed(purchase)) continue;
          const { id, intent, song } = purchase;
          if (!remember || !protect) {
            pins.exec(`CREATE TABLE IF NOT EXISTS pin_returned_doubt (operation_id TEXT PRIMARY KEY);
              ${returnedFilesSchema}`);
            // This boundary survives later returns, including when the purchase
            // itself is absent. A newer bucket starts after a recorded give-up.
            const boundary = has(pins, "pin_buckets_gone") ? "(SELECT COALESCE(max(through),0) FROM pin_buckets_gone)" : "0";
            protect = pins.prepare(`INSERT OR IGNORE INTO pin_returned_files(operation_id, uri, song, after_generation)
              VALUES(?,?,?,${boundary})`);
            remember = pins.prepare("INSERT OR IGNORE INTO pin_returned_doubt(operation_id) VALUES(?)");
          }
          // Keep the ordinary retry fence too. The application binds the
          // removal intent even when the journal names different bytes.
          remember.run(id);
          remember.run(videoHold.purchase + id);
          remember.run(videoHold.intent(id, intent));
          remember.run(videoHold.root(intent.uri));
          protect.run(id, intent.uri, Number(song));
        }
      } finally { db.close(); }
    }
    pins?.exec("COMMIT");
    return remember ? file : undefined;
  } finally { pins?.close(); }
}
