import { digest } from "../packages/protocol/index.ts";
import { studySong, type StudySong } from "../packages/study/lesson.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import {
  newestSongsEnd,
  olderSongPage,
  publicSongs,
  publicLyricManifest,
  readableLyrics,
  type PublicReadPorts,
} from "./community-public.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  telegramCheck,
  type ChatActor,
  type TelegramGrant,
} from "../packages/telegram/contracts.ts";
import type {
  TelegramCatalogPort,
  TelegramOffers,
  TelegramPublicAudio,
  TelegramSong,
} from "../packages/telegram/study-contracts.ts";
import { httpsOrigin } from "../packages/telegram/security.ts";
import { songChange } from "./song-changes.ts";

/** Reconstruct a public DTO rather than forwarding a reward API object that
 * might contain account credit, balances, wallets or claim information. */
export function telegramPublicOffers(
  value: TelegramOffers,
  now: number,
): TelegramOffers {
  if (value.state !== "ready") return { state: "unavailable" };
  telegramCheck(
    Number.isSafeInteger(value.readAt) &&
      value.readAt <= now &&
      Number.isSafeInteger(value.validUntil) &&
      value.validUntil > now &&
      value.validUntil <= value.readAt + 300_000 &&
      value.offers.length <= 20,
    "telegram_offer_projection_invalid",
    503,
  );
  const offers = value.offers.map((offer) => {
    telegramCheck(
      typeof offer.id === "string" &&
        offer.id.length > 0 &&
        offer.id.length <= 80 &&
        ["practice", "testnet", "live"].includes(offer.mode) &&
        Number.isSafeInteger(offer.opensAt) &&
        Number.isSafeInteger(offer.cutoffAt) &&
        offer.cutoffAt > offer.opensAt &&
        Number.isSafeInteger(offer.tickets) &&
        offer.tickets >= 0 &&
        offer.tickets <= 1_000_000 &&
        offer.activities.length > 0 &&
        offer.activities.every((activity) =>
          ["study", "karaoke", "dance"].includes(activity),
        ) &&
        typeof offer.rules === "string" &&
        offer.rules.length <= 600,
      "telegram_offer_projection_invalid",
      503,
    );
    return {
      id: offer.id,
      mode: offer.mode,
      opensAt: offer.opensAt,
      cutoffAt: offer.cutoffAt,
      tickets: offer.tickets,
      activities: [...offer.activities],
      rules: offer.rules,
    };
  });
  return {
    state: "ready",
    readAt: value.readAt,
    validUntil: value.validUntil,
    offers,
  };
}
/** Eight pages of the bot's twelve. */
const OLDER_SONGS = 96;
export function telegramPublishedCatalog(options: {
  db: D1Database;
  config: CommunityConfig;
  reads: PublicReadPorts;
  origin: string;
  now?: () => number;
  publicOffers(songKey: string, postId: string): Promise<TelegramOffers>;
  nextDrawAt(): Promise<number | null>;
  songProgress(
    grant: TelegramGrant,
    song: StudySong,
  ): Promise<{ streak: number | null; resumable: boolean | null }>;
  referenceAudio: TelegramCatalogPort["referenceAudio"];
}): TelegramCatalogPort {
  const origin = httpsOrigin(options.origin),
    now = options.now ?? Date.now,
    isWithdrawn = async (postId: string) =>
      Boolean((await songChange(options.db, options.config.communityId, postId)).withdrawnAt);
  async function source(song: StudySong) {
    telegramCheck(
      song.communityId === options.config.communityId &&
        song.postsContract === options.config.postsContract &&
        song.chainId === options.config.chainId,
      "telegram_wrong_community",
      403,
    );
    telegramCheck(!(await isWithdrawn(song.postId)), "telegram_song_withdrawn", 410);
    const records = await publicSongs(
      options.db,
      options.config,
      options.reads,
      song.postId,
    );
    if (records.length !== 1)
      telegramCheck(!(await isWithdrawn(song.postId)), "telegram_song_withdrawn", 410);
    telegramCheck(records.length === 1, "telegram_song_unavailable", 404);
    const lyrics = await publicLyricManifest(
      records[0].post,
      options.reads.transport,
      options.reads.contentCache,
    );
    telegramCheck(
      lyrics && lyrics.revision === song.lyricRevision,
      "telegram_song_revision_changed",
      409,
    );
    return { post: records[0].post, lyrics };
  }
  /** The song a button or a chosen song names. Its key is a hash, so this
   * compares it with every indexed song, however old. All lyrics that are
   * published here are revision 1. */
  async function named(key: string) {
    const { chainId, postsContract, communityId } = options.config,
      { results } = await options.db
        .withSession("first-primary")
        .prepare("SELECT DISTINCT post_id FROM public_post_revisions WHERE community_id=?")
        .bind(communityId)
        .all<{ post_id: string }>();
    for (const { post_id: postId } of results) {
      const song = studySong({ chainId, postsContract, communityId, postId, lyricRevision: 1 });
      if (digest(song) === key) return song;
    }
  }
  /** Null for a song without enough readable lyrics, unless `known` names it. */
  async function project(
    actor: ChatActor,
    post: Awaited<ReturnType<typeof publicSongs>>[number]["post"],
    lyrics: Awaited<ReturnType<typeof publicLyricManifest>>,
    grant: TelegramGrant | null,
    known?: StudySong,
  ) {
    telegramCheck(
      actor.communityId === options.config.communityId &&
        (!grant || grant.communityId === actor.communityId),
      "telegram_wrong_community",
      403,
    );
    if (lyrics && studySourceLines(lyrics).lines.length < 4) return null;
    const song = lyrics
      ? studySong({
          chainId: lyrics.chainId,
          postsContract: lyrics.postsContract,
          communityId: lyrics.communityId,
          postId: lyrics.postId,
          lyricRevision: lyrics.revision,
        })
      : known;
    if (!song) return null;
    const key = digest(song),
      audio = post.media.find((media) => media.role === "audio");
    telegramCheck(audio, "telegram_public_audio_missing", 503);
    const title =
      (await songChange(options.db, post.communityId, post.postId)).title ??
      post.title;
    const offers = await options
      .publicOffers(key, post.postId)
      .then((value) => telegramPublicOffers(value, now()))
      .catch(() => ({ state: "unavailable" as const }));
    const personal = grant
      ? await options
          .songProgress(grant, song)
          .catch(() => ({ streak: null, resumable: null }))
      : { streak: null, resumable: false };
    telegramCheck(
      personal.streak === null ||
        (Number.isSafeInteger(personal.streak) && personal.streak >= 0),
      "telegram_progress_invalid",
      503,
    );
    const publicAudio: TelegramPublicAudio = {
      url: `${origin}/api/public/posts/${post.postId}/audio`,
      sha256: audio.sha256,
      filename: `${
        title
          .replace(/[^A-Za-z0-9 _-]/g, "")
          .trim()
          .slice(0, 100) || "song"
      }.mp3`,
      byteLength: audio.byteLength,
    };
    return {
      key,
      title,
      song,
      publicAudio,
      offers,
      streak: personal.streak,
      resumable: personal.resumable,
    } satisfies TelegramSong;
  }
  const catalog: TelegramCatalogPort = {
    async list(actor, grant, after) {
      telegramCheck(
        actor.communityId === options.config.communityId,
        "telegram_wrong_community",
        403,
      );
      const older = after
        ? await olderSongPage(options.db, options.config.communityId, after, OLDER_SONGS)
        : undefined;
      const records = older && !older.page.length ? [] : await publicSongs(
          options.db,
          options.config,
          options.reads,
          older && (async () => older.page),
        ),
        lyrics = await readableLyrics(records.map(({ post }) => post), options.reads),
        songs: TelegramSong[] = [];
      for (const [index, record] of records.entries()) {
        const song = await project(actor, record.post, lyrics[index], grant);
        if (song) songs.push(song);
      }
      const drawAt = await options.nextDrawAt().catch(() => null);
      return {
        songs,
        next: older
          ? older.next
          : await newestSongsEnd(options.db, options.config.communityId),
        drawAt:
          drawAt !== null && Number.isSafeInteger(drawAt) && drawAt > now()
            ? drawAt
            : null,
      };
    },
    async song(actor, key, grant) {
      telegramCheck(
        actor.communityId === options.config.communityId,
        "telegram_wrong_community",
        403,
      );
      const known = await named(key);
      if (known)
        telegramCheck(!(await isWithdrawn(known.postId)), "telegram_song_withdrawn", 410);
      const [record] = known
        ? await publicSongs(options.db, options.config, options.reads, known.postId)
        : [];
      if (known && !record)
        telegramCheck(!(await isWithdrawn(known.postId)), "telegram_song_withdrawn", 410);
      telegramCheck(record, "telegram_song_revision_changed", 409);
      // A download or a link needs no lyrics, so an unreadable file stops neither.
      const [lyrics] = await readableLyrics([record.post], options.reads),
        song = await project(actor, record.post, lyrics, grant, known);
      telegramCheck(song?.key === key, "telegram_song_revision_changed", 409);
      return song;
    },
    async lines(song) {
      return studySourceLines((await source(song)).lyrics).lines.map(
        (entry) => entry.line,
      );
    },
    withdrawn: isWithdrawn,
    referenceAudio: options.referenceAudio,
  };
  return catalog;
}
