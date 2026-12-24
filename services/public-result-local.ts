import { canonical } from "../packages/community/common.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicResultStore } from "./public-result-store.ts";
import { songChangeKey } from "./song-changes.ts";

/** Everything the community's own database says about which songs are public.
 * A first publication writes no song row: a proof adds it later. So the songs
 * whose posting has ended as published are named too, from the same write that
 * tells their author, and so are those that only wait for the catalogue, marked as
 * open: the feed shows them, and other answers change once they are published.
 * Three reads in one request, none of them a scan of all posts. */
export async function localSongs(db: D1Database, communityId: string) {
  const session = db.withSession("first-primary"),
    [{ results: rows }, { results: published }, { results: open }] = await session.batch([
      session
        .prepare(
          `SELECT p.post_id,p.revision,p.quarantined,p.manifest_sha256,p.transaction_hash,p.block_hash,
        json_extract(p.manifest_json,'$.schema') AS schema,k.value AS change
       FROM public_post_revisions p LEFT JOIN karaoke_state k ON k.key=${songChangeKey("p.community_id", "p.post_id")}
       WHERE p.community_id=? ORDER BY p.post_id,p.revision`,
        )
        .bind(communityId),
      // Some posts also wait for the catalogue's acknowledgement.
      session
        .prepare(
          `SELECT s.post_id,o.reservation_id,o.intent_sha256 FROM publication_jobs j
           JOIN media_submissions s ON s.submission_id=j.submission_id
           LEFT JOIN publication_catalog_obligations o ON o.job_id=j.job_id AND o.state='complete'
             AND o.promotion_receipt_json IS NOT NULL AND json_extract(o.intent_json,'$.communityId')=?
           WHERE j.phase='published' ORDER BY s.post_id,o.reservation_id`,
        )
        .bind(communityId),
      session
        .prepare(
          `SELECT s.post_id,o.reservation_id,o.intent_sha256,1 AS open FROM publication_jobs j
           JOIN media_submissions s ON s.submission_id=j.submission_id
           JOIN publication_catalog_obligations o ON o.job_id=j.job_id
           WHERE ${awaitingCatalog("j", "o")} AND json_extract(o.intent_json,'$.communityId')=? ORDER BY s.post_id`,
        )
        .bind(communityId),
    ]);
  return JSON.stringify([rows, [...published, ...open]]);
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

/** The chain has another configuration than the one that was just read. Which
 * one is not proved yet, so everything kept for this community ends. */
export function retireCommunity(store: PublicResultStore, communityId: string, since: number) {
  store.retire(
    (value) => (value as { config?: CommunityConfig }).config?.communityId === communityId,
    since,
  );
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
