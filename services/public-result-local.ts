import { canonical } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicResultStore } from "./public-result-store.ts";

/** Everything the community's own database says about which songs are public. */
export async function localSongs(db: D1Database, communityId: string) {
  const session = db.withSession("first-primary");
  const { results: rows } = await session
    .prepare(
      `SELECT post_id,revision,quarantined,manifest_sha256,transaction_hash,block_hash,
        json_extract(manifest_json,'$.schema') AS schema
       FROM public_post_revisions WHERE community_id=? ORDER BY post_id,revision`,
    )
    .bind(communityId)
    .all<{ schema: string }>();
  // Only this kind of post waits for the catalogue's acknowledgement.
  const { results: acknowledged } = rows.some((row) => row.schema === "pirate.community-post/4")
    ? await session
        .prepare(
          `SELECT s.post_id,o.reservation_id,o.intent_sha256 FROM publication_catalog_obligations o
           JOIN publication_jobs j ON j.job_id=o.job_id
           JOIN media_submissions s ON s.submission_id=j.submission_id
           WHERE o.state='complete' AND o.promotion_receipt_json IS NOT NULL AND j.phase='published'
           AND json_extract(o.intent_json,'$.communityId')=? ORDER BY s.post_id,o.reservation_id`,
        )
        .bind(communityId)
        .all()
    : { results: [] };
  return JSON.stringify([rows, acknowledged]);
}

/** Proves something against song rows that did not change meanwhile. The proof
 * itself brings the rows up to the chain, so a new song costs a second pass. */
export async function settledSongs<T>(
  db: D1Database,
  communityId: string,
  prove: () => Promise<T>,
) {
  for (let pass = 1; ; pass++) {
    const before = await localSongs(db, communityId),
      value = await prove(),
      songs = await localSongs(db, communityId),
      settled = songs === before;
    if (settled || pass === 2) return { value, songs, settled };
  }
}

/** A changed configuration ends the reuse of everything proved under another. */
export function retireOtherConfigurations(
  store: PublicResultStore,
  config: CommunityConfig,
  since: number,
) {
  const now = canonical(config);
  store.retire((value) => {
    const other = (value as { config?: CommunityConfig }).config;
    return other?.communityId === config.communityId && canonical(other) !== now;
  }, since);
}
