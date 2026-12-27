import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { bytes32, canonical, hashJson } from "../../packages/community/common.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import type { MediaRecord } from "../../packages/community-media/contracts.ts";
import { videoPinScope, type VideoPinSite } from "../../packages/community-media/video-pin.ts";
import { videoRemoved } from "../../services/community-video-publication.ts";
import { returnedFilesSchema, videoHold } from "./community-video-pins.ts";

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
  return (id: string, scope: ReturnType<typeof videoPinScope>, intent: unknown) => {
    if (held && held.get(videoHold.purchase + id)) return false;
    const pin = find.get(id);
    if (!pin || pin.intent_json !== canonical(intent) || pin.grant_hash !== hashJson({ ...scope, role: "video-post" }) ||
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
export function videoPinReport(application: string, journal: string | undefined, installationId: string, config: VideoPinSite, limit: number) {
  const db = new DatabaseSync(application, { readOnly: true });
  let pins: DatabaseSync | undefined;
  const carried = new Set<string>(), missing = new Map<string, string>();
  try {
    pins = journal ? new DatabaseSync(journal, { readOnly: true }) : undefined;
    const confirmed = pins && confirmedPurchases(pins, installationId);
    // A hold remains a responsibility even when a later application snapshot
    // no longer lists the post. Only the purchase key names an operation.
    if (pins && has(pins, "pin_returned_doubt")) {
      for (const row of pins.prepare("SELECT operation_id FROM pin_returned_doubt WHERE operation_id GLOB ?").iterate(videoHold.purchase + "*"))
        carried.add(String(row.operation_id).slice(videoHold.purchase.length));
    }
    for (const { id, scope, intent } of purchases(db, config)) {
      if (!carried.has(id) && !confirmed?.(id, scope, intent)) missing.set(id, scope.role);
    }
    // One warning per journal, one name per lost operation. The archive
    // keeps all the names even if the short answer has to truncate them.
    const losses = [...missing].map(([id, role]) => `${role} purchase ${id}`);
    const prefix = `Published video lacks storage records (new losses: ${losses.length}) for `;
    return {
      carried: carried.size,
      problem: losses.length ? prefix + losses.join(", ") : undefined,
      short: losses.length > limit ? prefix + losses.slice(0, limit).join(", ") + " (full list in the copy)" : undefined,
    };
  } catch { return { carried: carried.size, problem: "Published video storage records could not be checked" }; }
  finally { pins?.close(); db.close(); }
}

/** A signed removal carries an intent even for an upload that never started.
 * Before placement finishes, preserve the missing operation IDs in the same
 * doubt journal as other interrupted purchases. Never supply a credential,
 * purchase, settlement or removal on the lost site's behalf. */
export async function keepMissingVideoPins(state: string, names: string[]) {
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
        if (!has(db, "community_media") || !has(db, "native_application_original")) continue;
        const original = db.prepare("SELECT original_json FROM native_application_original WHERE singleton=1").get();
        const { record } = await web2NativeOriginal(String(original?.original_json));
        let confirmed: ReturnType<typeof confirmedPurchases> | undefined;
        for (const { id, scope, intent } of purchases(db, record.body.draft.configuration)) {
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
          if (confirmed(id, scope, intent)) continue;
          if (!remember || !protect) {
            pins.exec(`CREATE TABLE IF NOT EXISTS pin_returned_doubt (operation_id TEXT PRIMARY KEY);
              ${returnedFilesSchema}`);
            protect = pins.prepare("INSERT OR IGNORE INTO pin_returned_files(operation_id, uri) VALUES(?,?)");
            remember = pins.prepare("INSERT OR IGNORE INTO pin_returned_doubt(operation_id) VALUES(?)");
          }
          // Keep the ordinary retry fence too. The application binds the
          // removal intent even when the journal names different bytes.
          remember.run(id);
          remember.run(videoHold.purchase + id);
          remember.run(videoHold.intent(id, intent));
          remember.run(videoHold.root(intent.uri));
          protect.run(id, intent.uri);
        }
      } finally { db.close(); }
    }
    pins?.exec("COMMIT");
    return remember ? file : undefined;
  } finally { pins?.close(); }
}
