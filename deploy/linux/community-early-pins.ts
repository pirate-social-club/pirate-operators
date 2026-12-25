import { exact, insist, jsonBody, text } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import type { IpfsTransport } from "../../packages/community/ipfs.ts";
import { authorizeServiceRequest, type ManagedPairing } from "../../packages/moderation/pairing.ts";
import { pinOperationId, type ReleaseRole } from "../../packages/release/artifacts.ts";
import type { OwnerBudgetGrant } from "../../packages/release/owner-grant.ts";
import { ownerReleaseKey, ownerReleaseRoles } from "../../packages/release/owner-release.ts";
import type { CommunityPinExecutorInputs } from "./community-publication-pins.ts";
import {
  bucketsGone,
  LATE_ADD_MS,
  removalImpossible,
  removeRoot,
} from "./community-video-pins.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";

export interface EarlyPinAuthority {
  origin: string;
  ownerGrant: OwnerBudgetGrant;
  pairings: ManagedPairing[];
  currentConfiguration(): Promise<CommunityConfig>;
}

const releaseKeyOf = async (db: D1Database, grant: OwnerBudgetGrant, jobId: string) =>
  await db.prepare("SELECT release_key FROM owner_releases WHERE job_id=?").bind(jobId).first<string>("release_key") ??
    ownerReleaseKey(grant, jobId);

/** Whether a removal of this root was sent and is not known to be over: it has
 * not succeeded yet, or one of its requests got no answer within the last hour.
 * The record is saved before the send, so it also holds after a restart. */
export const openRemoval = async (db: D1Database, uri: string, now: number) => await db.prepare(
  `SELECT 1 FROM video_pin_removal_attempts a JOIN video_pin_removals r ON r.operation_id=a.operation_id
   JOIN funded_pins f ON f.operation_id=a.operation_id LEFT JOIN pin_removals_unanswered u ON u.operation_id=a.operation_id
   WHERE json_extract(f.intent_json,'$.uri')=? AND (r.completed=0 OR u.sent_at>?)`,
).bind(uri, now - LATE_ADD_MS).first() !== null;

/** The clocks of the server and of the chain may differ by this much. */
const CLOCKS_MS = 10 * 60_000;

/** Whether the manifest of a post on the chain was in a bucket that is gone. This
 * service stores every manifest before its post is sent, so one that it never sent
 * was stored by a lost site after the copy was made. If the site was lost once more
 * since then, only the time of the post tells which bucket that was. One that was
 * sent to a later bucket is not lost, however long it cannot be read. */
async function manifestLost(db: D1Database, input: CommunityPinExecutorInputs, uri: string, postedAt: number) {
  const { through, notedAt, here } = await bucketsGone(db, input);
  if (!through) return false;
  // Only a record of the first lost site can lack its token number.
  const { results } = await db.prepare(
    `SELECT f.provider_receipt_json,f.result_json,COALESCE(c.generation,0) AS generation
     FROM funded_pins f LEFT JOIN pin_credentials c ON c.operation_id=f.operation_id
     WHERE f.state<>'prepared' AND json_extract(f.intent_json,'$.uri')=?`,
  ).bind(uri).all<{ provider_receipt_json: string | null; result_json: string | null; generation: number }>();
  const sent = results.filter(
    (r) => r.result_json !== null || pinRefusalStatus(r.provider_receipt_json) === null,
  );
  return sent.length
    ? Math.max(...sent.map((r) => r.generation)) <= through
    : here || postedAt * 1000 < notedAt - CLOCKS_MS;
}

/** Whether a file of this song was in a bucket that is gone. Such a song can
 * never be posted whole. Reads only this service's own records. */
export async function songFilesLost(
  db: D1Database,
  input: CommunityPinExecutorInputs,
  request: Request,
  authority: EarlyPinAuthority,
) {
  const { body } = await authorizeServiceRequest(db, await jsonBody(request), "release_files_lost",
    authority.origin, authority.pairings, authority.currentConfiguration);
  if ("manifestUri" in body) {
    exact(body, ["manifestUri", "postedAt"]);
    const { postedAt } = body;
    insist(typeof postedAt === "number" && Number.isSafeInteger(postedAt) && postedAt > 0, "invalid_request");
    return Response.json({ lost: await manifestLost(db, input, ipfsUri(body.manifestUri), postedAt) }, { headers: { "cache-control": "no-store" } });
  }
  exact(body, ["jobId"]);
  const { through: gone } = await bucketsGone(db, input);
  const jobId = text(body.jobId, 128);
  const { results: inGone } = gone > 0
    ? await db.prepare(
        `SELECT f.provider_receipt_json,f.result_json FROM funded_pins f JOIN pin_credentials c ON c.operation_id=f.operation_id
         WHERE f.grant_hash=? AND f.state<>'prepared' AND c.generation<=?`,
      ).bind(await releaseKeyOf(db, authority.ownerGrant, jobId), gone).all<{ provider_receipt_json: string | null; result_json: string | null }>()
    : { results: [] };
  const lost = inGone.some(
    (r) => r.result_json !== null || pinRefusalStatus(r.provider_receipt_json) === null,
  );
  return Response.json({ lost }, { headers: { "cache-control": "no-store" } });
}

/** Takes back one file of a song that ended before it could be posted. The
 * site's publisher asks for it by job and role. The caller lets no add run at
 * the same time, so a file that another song stores is never removed. */
export async function removeSongPin(
  db: D1Database,
  input: CommunityPinExecutorInputs,
  send: IpfsTransport,
  request: Request,
  authority: EarlyPinAuthority,
) {
  const { body } = await authorizeServiceRequest(db, await jsonBody(request), "release_pin_remove",
    authority.origin, authority.pairings, authority.currentConfiguration);
  exact(body, ["jobId", "role"]);
  const jobId = text(body.jobId, 128), role = text(body.role, 32) as ReleaseRole;
  insist((ownerReleaseRoles as readonly string[]).includes(role), "unsupported_release_artifact", 400);
  const id = pinOperationId(await releaseKeyOf(db, authority.ownerGrant, jobId), role);
  // From here on a delayed request can no longer send this file.
  await db.prepare("INSERT INTO video_pin_removals(operation_id) VALUES(?) ON CONFLICT DO NOTHING").bind(id).run();
  const done = await db.prepare("SELECT completed FROM video_pin_removals WHERE operation_id=?").bind(id)
    .first<number>("completed");
  const row = await db.prepare(
    `SELECT f.state,f.provider_receipt_json,f.result_json,json_extract(f.intent_json,'$.uri') AS uri,c.generation FROM funded_pins f
     LEFT JOIN pin_credentials c ON c.operation_id=f.operation_id WHERE f.operation_id=?`,
  ).bind(id).first<{ state: string; provider_receipt_json: string | null; result_json: string | null; uri: string; generation: number | null }>();
  const definitelyUnstored =
    row !== null &&
    row.result_json === null &&
    pinRefusalStatus(row.provider_receipt_json) !== null;
  if (!done && row && row.state !== "prepared" && !definitelyUnstored) {
    const uri = ipfsUri(row.uri);
    // The same recording may belong to another song or video that stays.
    const { results: others } = await db.prepare(
      `SELECT f.provider_receipt_json,f.result_json FROM funded_pins f WHERE f.operation_id<>? AND f.state<>'prepared' AND json_extract(f.intent_json,'$.uri')=?
       AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id)`,
    ).bind(id, uri).all<{ provider_receipt_json: string | null; result_json: string | null }>();
    const shared = others.some(
      (other) =>
        other.result_json !== null ||
        pinRefusalStatus(other.provider_receipt_json) === null,
    );
    if (!shared) {
      let generation = row.generation;
      if (
        generation === null &&
        (await db
          .prepare("SELECT 1 FROM pin_returned_doubt WHERE operation_id=?")
          .bind(id)
          .first())
      ) {
        generation = (await input.vault.status())?.generation ?? null;
      }
      insist(generation, "community_pin_generation_unknown", 409);
      let settled = row.state === "confirmed";
      if (!settled) {
        // Counted from here, as for videos. The file's own record can be made
        // long before the file is sent.
        const now = (input.now ?? Date.now)();
        await db.prepare("INSERT INTO video_pin_removals_unconfirmed VALUES(?,?) ON CONFLICT DO NOTHING").bind(id, now).run();
        const since = await db.prepare("SELECT since FROM video_pin_removals_unconfirmed WHERE operation_id=?").bind(id).first<number>("since");
        settled = since !== null && since < now - LATE_ADD_MS;
      }
      if (generation <= (await bucketsGone(db, input)).through) await removalImpossible(db, id);
      else await input.vault.useToken((token) => removeRoot(db, id, uri.slice(7), settled, token, send, input.now),
        await input.vault.removalGeneration(generation));
    }
  }
  await db.prepare("UPDATE video_pin_removals SET completed=1 WHERE operation_id=?").bind(id).run();
  return Response.json({ removed: true }, { headers: { "cache-control": "no-store" } });
}
