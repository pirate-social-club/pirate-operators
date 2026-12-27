import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { bytes32, canonical, hashJson } from "../../packages/community/common.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import type { MediaRecord } from "../../packages/community-media/contracts.ts";
import { videoPinScope, type VideoPinSite } from "../../packages/community-media/video-pin.ts";
import { videoRemoved } from "../../services/community-video-publication.ts";

export const PIN_JOURNAL = "wizard/community-pin-journal/pin-journal.sqlite";
const has = (db: DatabaseSync, table: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);

/** The intents are saved before the first upload. Only after both pins confirm
 * can the site prepare the create operation. Keep both obligations through a
 * withdrawal until the same check as the eraser says it has finished. */
function* purchases(db: DatabaseSync, config: VideoPinSite) {
  if (!has(db, "community_media")) return;
  for (const row of db.prepare("SELECT state,body FROM community_media WHERE json_extract(body,'$.videoPost') IS NOT NULL").iterate()) {
    const record = JSON.parse(String(row.body)) as MediaRecord, post = record.videoPost!;
    if (!post.operation && !post.transactionHash && row.state !== "ready") continue;
    if (["withdrawn", "revoked", "expired"].includes(String(row.state)) && videoRemoved(record)) continue;
    for (const role of ["video", "manifest"] as const) {
      const scope = videoPinScope(config, bytes32(post.postId), role);
      yield { id: hashJson(scope), scope, intent: post[role] };
    }
  }
}

/** Both paths are private SQLite snapshots. Never start the executor here:
 * it would initialize a missing journal or fill in its installation ID. */
export function videoPinsFit(application: string, journal: string | undefined, installationId: string, config: VideoPinSite) {
  const db = new DatabaseSync(application, { readOnly: true });
  let pins: DatabaseSync | undefined;
  try {
    let find: StatementSync | undefined;
    for (const { id, scope, intent } of purchases(db, config)) {
      if (!find) {
        if (!journal) return false;
        pins = new DatabaseSync(journal, { readOnly: true });
        if (pins.prepare("SELECT installation_id FROM pin_installation WHERE id=1").get()?.installation_id !== installationId) return false;
        find = pins.prepare(`SELECT f.intent_json,f.grant_hash,f.result_json,c.generation
          FROM funded_pins f JOIN pin_credentials c USING(operation_id)
          WHERE f.operation_id=? AND f.state='confirmed'`);
      }
      const pin = find.get(id);
      if (!pin || pin.intent_json !== canonical(intent) || pin.grant_hash !== hashJson({ ...scope, role: "video-post" }) ||
        typeof pin.generation !== "number" || !Number.isSafeInteger(pin.generation) || pin.generation < 1 ||
        typeof pin.result_json !== "string") return false;
      const { retained, gateway, verifiedAt, ...stored } = JSON.parse(pin.result_json);
      if (retained !== true || canonical(stored) !== pin.intent_json) return false;
    }
    return true;
  } catch { return false; } finally { pins?.close(); db.close(); }
}

/** A signed removal carries an intent even for an upload that never started.
 * Before placement finishes, preserve the missing operation IDs in the same
 * doubt journal as other interrupted purchases. Never supply a credential,
 * purchase, settlement or removal on the lost site's behalf. */
export async function keepMissingVideoPins(state: string, names: string[]) {
  const file = join(state, PIN_JOURNAL);
  let pins: DatabaseSync | undefined;
  let find: StatementSync | undefined, remember: StatementSync | undefined;
  try {
    for (const name of names) {
      if (!name.startsWith("data/db/") || !name.endsWith(".sqlite")) continue;
      const path = join(state, name);
      if ((await lstat(path)).size < 512) continue; // Less than one SQLite page.
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (!has(db, "community_media") || !has(db, "native_application_original")) continue;
        const original = db.prepare("SELECT original_json FROM native_application_original WHERE singleton=1").get();
        const { record } = await web2NativeOriginal(String(original?.original_json));
        for (const { id } of purchases(db, record.body.draft.configuration)) {
          if (!pins) {
            if (!names.includes(PIN_JOURNAL)) {
              await mkdir(dirname(file), { mode: 0o700, recursive: true });
              const created = await open(file, "a", 0o600);
              await created.close();
            }
            pins = new DatabaseSync(file);
            pins.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
            if (has(pins, "funded_pins")) find = pins.prepare("SELECT 1 FROM funded_pins WHERE operation_id=?");
          }
          if (find?.get(id)) continue;
          if (!remember) {
            pins.exec("CREATE TABLE IF NOT EXISTS pin_returned_doubt (operation_id TEXT PRIMARY KEY)");
            remember = pins.prepare("INSERT OR IGNORE INTO pin_returned_doubt(operation_id) VALUES(?)");
          }
          remember.run(id);
        }
      } finally { db.close(); }
    }
    pins?.exec("COMMIT");
    return remember ? file : undefined;
  } finally { pins?.close(); }
}
