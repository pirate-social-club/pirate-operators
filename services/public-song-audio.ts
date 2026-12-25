import { CommunityError, insist } from "../packages/community/common.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import { reported, watched } from "./public-chain-watch.ts";
import { localSongs, retireOtherConfigurations, settledSongs } from "./public-result-local.ts";
import type { PublicCheck, PublicResultStore } from "./public-result-store.ts";
import { songChange } from "./song-changes.ts";

export type PublicSongRecord = Awaited<ReturnType<typeof publicSongs>>[number];

interface KeptAudioSong {
  readonly config: CommunityConfig;
  /** The song rows of the community's own database this proof stood on. */
  readonly songs: string;
  readonly record: PublicSongRecord;
}

export interface PublicSongAudioInput {
  store: PublicResultStore;
  db: D1Database;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads: PublicReadPorts;
  background: (refresh: Promise<unknown>) => void;
}

export interface ProvedSongAudio {
  readonly config: CommunityConfig;
  readonly record: PublicSongRecord;
  readonly revalidate: () => Promise<void>;
}

const audioKey = (communityId: string, postId: string) =>
  `songaudio:${communityId}:${postId}`;

/** Pre-warms audio proofs for published songs already proved by publicSongFeed
 * under the same check timestamp, so the first piece after a feed read or
 * scheduler tick needs zero chain calls. */
export function keepAudioSongs(
  store: PublicResultStore,
  config: CommunityConfig,
  songs: string,
  records: readonly PublicSongRecord[],
  verifiedAt: number,
) {
  for (const record of records) {
    const kept: KeptAudioSong = { config, songs, record };
    store.put(audioKey(config.communityId, record.post.postId), kept, verifiedAt);
  }
}

/** Rechecks only this song's local state on the primary D1 session after opening
 * R2 or before returning 304/HEAD/206/200, so a withdrawal, quarantine, or failed
 * early-catalogue job mid-request cancels the stream instead of leaking bytes. */
async function revalidateAudioSong(
  db: D1Database,
  config: CommunityConfig,
  record: PublicSongRecord,
) {
  const { postId, communityId, revision, schema, recognition } = record.post;
  const session = db.withSession("first-primary");
  const queries = [
    session
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(`publicSong:${communityId}:${postId}`),
    session
      .prepare(
        `SELECT revision,quarantined,transaction_hash FROM public_post_revisions
         WHERE community_id=? AND post_id=? ORDER BY revision DESC LIMIT 1`,
      )
      .bind(communityId, postId),
    ...(schema === "pirate.community-post/4" && recognition
      ? [
          session
            .prepare(
              `SELECT o.state FROM publication_catalog_obligations o
               JOIN publication_jobs j ON j.job_id=o.job_id
               JOIN media_submissions s ON s.submission_id=j.submission_id
               WHERE o.reservation_id=? AND o.intent_sha256=? AND s.post_id=?
                 AND json_extract(o.intent_json,'$.communityId')=?
                 AND ((o.state='complete' AND o.promotion_receipt_json IS NOT NULL AND j.phase='published')
                   OR (json_extract(o.intent_json,'$.configurationRevision')=? AND ${awaitingCatalog("j", "o")}))`,
            )
            .bind(
              recognition.reservationId,
              recognition.intentSha256,
              postId,
              communityId,
              config.configurationRevision,
            ),
        ]
      : []),
  ];
  const results = await session.batch(queries);
  const changeRow = results[0]?.results[0] as { value?: string } | undefined;
  if (changeRow?.value && (JSON.parse(changeRow.value) as { withdrawnAt?: number }).withdrawnAt) {
    throw new CommunityError("public_song_not_found", 404);
  }
  const revRow = results[1]?.results[0] as
    | { revision: number; quarantined: number; transaction_hash: string }
    | undefined;
  insist(
    revRow &&
      revRow.quarantined === 0 &&
      revRow.revision === revision &&
      revRow.transaction_hash === record.transactionHash,
    "public_song_not_found",
    404,
  );
  if (schema === "pirate.community-post/4" && recognition) {
    insist(results[2]?.results[0], "public_song_not_found", 404);
  }
}

/** One song's chain proof and configuration for public audio GET/HEAD playback,
 * reused up to 90 s (15 s fresh before background refresh) under the same trust
 * boundary as publicClip. Uses a dedicated key so early-listed `posted` songs
 * never leak into `published`-only callers, and proves configuration + song
 * atomically inside one check so TTLs never compound past 90 s. Local operator
 * withdrawals, quarantines, and failed early-catalogue jobs refuse immediately. */
export async function publicSongAudio(
  input: PublicSongAudioInput,
  postId: string,
): Promise<ProvedSongAudio> {
  const { store, db, communityId, reads } = input;
  // Immediate local refusal without touching the store or the chain.
  if ((await songChange(db, communityId, postId)).withdrawnAt) {
    throw new CommunityError("public_song_not_found", 404);
  }
  const key = audioKey(communityId, postId);
  const held = store.peek<KeptAudioSong>(key);
  if (held && held.songs !== (await localSongs(db, communityId))) {
    store.drop(key);
  }
  const prove = async (check: PublicCheck): Promise<KeptAudioSong> => {
    const config = await input.configuration();
    retireOtherConfigurations(store, config, check.startedAt);
    const { value: records, songs, settled } = await settledSongs(db, communityId, () =>
      watched(() => publicSongs(db, config, reads, postId, undefined, "posted")),
    );
    insist(records.length === 1, "public_song_not_found", 404);
    if (!settled) check.incomplete();
    return { config, songs, record: records[0]! };
  };
  const ask = () =>
    store.read<KeptAudioSong>(key, prove, input.background).catch((error: unknown) => {
      throw reported(error);
    });
  for (let pass = 1; pass <= 2; pass++) {
    const found = await ask();
    if ((await songChange(db, communityId, postId)).withdrawnAt) {
      store.drop(key);
      throw new CommunityError("public_song_not_found", 404);
    }
    if (found.songs === (await localSongs(db, communityId))) {
      const cloned = structuredClone(found);
      return {
        config: cloned.config,
        record: cloned.record,
        revalidate: () => revalidateAudioSong(db, cloned.config, cloned.record),
      };
    }
    store.drop(key);
  }
  // Song rows changed twice concurrently: prove once unshared for this request.
  const config = await input.configuration();
  const records = await publicSongs(db, config, reads, postId, undefined, "posted");
  insist(records.length === 1, "public_song_not_found", 404);
  const record = records[0]!;
  return {
    config,
    record,
    revalidate: () => revalidateAudioSong(db, config, record),
  };
}
