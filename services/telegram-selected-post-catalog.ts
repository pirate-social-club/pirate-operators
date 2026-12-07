import {
  bytes32,
  exact,
  hashJson,
  integer,
  object,
  text,
} from "../packages/community/common.ts";
import { readBounded, type IpfsTransport } from "../packages/community/ipfs.ts";
import { validatePost } from "../packages/community/post-manifest.ts";
import { digest } from "../packages/protocol/index.ts";
import { studySong, type StudySong } from "../packages/study/lesson.ts";
import { studySourceLines } from "../packages/study/public-source.ts";
import {
  sameScope,
  telegramCheck,
  validateScope,
  type BotScope,
  type ChatActor,
  type TelegramGrant,
} from "../packages/telegram/contracts.ts";
import { httpsOrigin } from "../packages/telegram/security.ts";
import type {
  TelegramCatalogPort,
  TelegramSong,
} from "../packages/telegram/study-contracts.ts";
import { publicLyricManifest } from "./community-public.ts";

const fields = [
  "schema",
  "origin",
  "chainId",
  "communityId",
  "postsContract",
  "postId",
  "transactionHash",
  "manifestSha256",
  "audioSha256",
  "lyricsSha256",
  "lyricRevision",
] as const;

export function selectedTelegramStudyPost(value: unknown) {
  const row = object(value);
  exact(row, fields);
  const postsContract = text(row.postsContract, 42);
  telegramCheck(
    row.schema === "pirate.telegram-public-study-post/1" &&
      row.chainId === 6343 &&
      /^0x[0-9a-f]{40}$/.test(postsContract),
    "telegram_selected_post_invalid",
    503,
  );
  return {
    origin: httpsOrigin(text(row.origin, 300)),
    chainId: row.chainId,
    communityId: bytes32(row.communityId),
    postsContract,
    postId: bytes32(row.postId),
    transactionHash: bytes32(row.transactionHash),
    manifestSha256: bytes32(row.manifestSha256),
    audioSha256: bytes32(row.audioSha256),
    lyricsSha256: bytes32(row.lyricsSha256),
    lyricRevision: integer(row.lyricRevision, 1, Number.MAX_SAFE_INTEGER),
  };
}

const referenceFields = [
  "schema",
  "chainId",
  "communityId",
  "postsContract",
  "postId",
  "lyricRevision",
  "clips",
] as const;
const clipFields = ["lineId", "lineVersion", "sha256", "byteLength"] as const;

export function selectedTelegramReferenceAudio(
  value: unknown,
  post: ReturnType<typeof selectedTelegramStudyPost>,
) {
  const row = object(value);
  exact(row, referenceFields);
  telegramCheck(
    row.schema === "pirate.telegram-reference-audio-selection/1" &&
      row.chainId === post.chainId &&
      row.communityId === post.communityId &&
      row.postsContract === post.postsContract &&
      row.postId === post.postId &&
      row.lyricRevision === post.lyricRevision,
    "telegram_reference_selection_invalid",
    503,
  );
  telegramCheck(
    Array.isArray(row.clips) && row.clips.length > 0 && row.clips.length <= 2000,
    "telegram_reference_selection_invalid",
    503,
  );
  const clips = row.clips.map((entry) => {
    const clip = object(entry);
    exact(clip, clipFields);
    return {
      lineId: bytes32(clip.lineId),
      lineVersion: integer(clip.lineVersion, 1, 1_000_000),
      sha256: bytes32(clip.sha256),
      byteLength: integer(clip.byteLength, 1, 1024 * 1024),
    };
  });
  telegramCheck(
    new Set(clips.map((clip) => clip.lineId)).size === clips.length,
    "telegram_reference_selection_invalid",
    503,
  );
  return {
    chainId: post.chainId,
    communityId: post.communityId,
    postsContract: post.postsContract,
    postId: post.postId,
    lyricRevision: post.lyricRevision,
    clips,
  };
}

export function verifiedTelegramReferenceAudio(
  value: unknown,
  post: ReturnType<typeof selectedTelegramStudyPost>,
  read: TelegramCatalogPort["referenceAudio"],
): TelegramCatalogPort["referenceAudio"] {
  const selection = selectedTelegramReferenceAudio(value, post);
  return async (line) => {
    const clip = selection.clips.find(
      (candidate) => candidate.lineId === line.lineId,
    );
    if (
      !clip ||
      line.chainId !== selection.chainId ||
      line.communityId !== selection.communityId ||
      line.postsContract !== selection.postsContract ||
      line.postId !== selection.postId ||
      line.lyricRevision !== selection.lyricRevision ||
      line.lineVersion !== clip.lineVersion
    )
      return null;
    const audio = await read(line).catch(() => null);
    return audio &&
      audio.sha256 === clip.sha256 &&
      audio.byteLength === clip.byteLength
      ? audio
      : null;
  };
}

/** Read the pinned signed-out publication and lyric lines. A changed or
 * unavailable site cannot silently substitute a lesson. */
export async function readTelegramSelectedPost(options: {
  selection: unknown;
  readSite?: (request: Request) => Promise<Response>;
  readIpfs?: IpfsTransport;
}) {
  const selection = selectedTelegramStudyPost(options.selection);
  const proofUrl =
    selection.origin + "/api/public/posts/" + selection.postId + "/proof";
  const audioUrl =
    selection.origin + "/api/public/posts/" + selection.postId + "/audio";
  const readSite = options.readSite ?? ((request: Request) => fetch(request));
  const response = await readSite(
    new Request(proofUrl, {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    }),
  );
  telegramCheck(
    response.status === 200 && !response.redirected,
    "telegram_song_unavailable",
    503,
  );
  const bytes = await readBounded(response, 64 * 1024);
  const proof = object(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const post = validatePost(proof.post);
  const audio = post.media.find((media) => media.role === "audio");
  const lyricBytes = post.media.find((media) => media.role === "lyrics");
  telegramCheck(
    proof.schema === "pirate.community-publication-proof/1" &&
      proof.transactionHash === selection.transactionHash &&
      post.chainId === selection.chainId &&
      post.communityId === selection.communityId &&
      post.postsContract === selection.postsContract &&
      post.postId === selection.postId &&
      hashJson(post) === selection.manifestSha256 &&
      audio?.sha256 === selection.audioSha256 &&
      lyricBytes?.sha256 === selection.lyricsSha256,
    "telegram_selected_post_changed",
    409,
  );
  const lyrics = await publicLyricManifest(post, options.readIpfs);
  telegramCheck(
    lyrics?.revision === selection.lyricRevision,
    "telegram_song_revision_changed",
    409,
  );
  const { lines } = studySourceLines(lyrics);
  telegramCheck(lines.length >= 4, "telegram_song_unavailable", 404);
  const song = studySong({
    chainId: lyrics.chainId,
    communityId: lyrics.communityId,
    postsContract: lyrics.postsContract,
    postId: lyrics.postId,
    lyricRevision: lyrics.revision,
  });
  const title = post.title;
  const view: TelegramSong = {
    key: digest(song),
    title,
    song,
    publicAudio: {
      url: audioUrl,
      sha256: audio.sha256,
      byteLength: audio.byteLength,
      filename:
        (title.replace(/[^A-Za-z0-9 _-]/g, "").trim().slice(0, 100) || "song") +
        ".mp3",
    },
    offers: { state: "unavailable" },
    streak: null,
    resumable: false,
  };
  return { view, lines: lines.map((entry) => entry.line) };
}

/** Pinned signed-out catalog for a selected post. Validates both community and
 * optional bot scope (botId + generation) so foreign bots cannot read songs. */
export function telegramSelectedPostCatalog(options: {
  selection: unknown;
  scope?: BotScope;
  readSite?: (request: Request) => Promise<Response>;
  readIpfs?: IpfsTransport;
  referenceAudio?: TelegramCatalogPort["referenceAudio"];
}): TelegramCatalogPort {
  const selection = selectedTelegramStudyPost(options.selection);
  const boundScope = options.scope ? validateScope(options.scope) : undefined;
  if (boundScope) {
    telegramCheck(
      boundScope.communityId === selection.communityId,
      "telegram_wrong_community",
      503,
    );
  }

  function authorize(actor: ChatActor, grant: TelegramGrant | null) {
    telegramCheck(
      actor.communityId === selection.communityId && grant === null,
      "telegram_wrong_community",
      403,
    );
    if (boundScope) {
      telegramCheck(sameScope(actor, boundScope), "telegram_wrong_bot", 403);
    }
  }

  const current = () => readTelegramSelectedPost(options);

  return {
    async list(actor, grant) {
      authorize(actor, grant);
      return { songs: [(await current()).view], drawAt: null };
    },
    async song(actor, key, grant) {
      authorize(actor, grant);
      const { view } = await current();
      telegramCheck(key === view.key, "telegram_song_revision_changed", 409);
      return view;
    },
    async lines(song: StudySong) {
      const { view, lines } = await current();
      telegramCheck(
        digest(song) === view.key,
        "telegram_song_revision_changed",
        409,
      );
      return lines;
    },
    async referenceAudio(line) {
      if (!options.referenceAudio) return null;
      const { lines } = await current();
      const exactLine = lines.find(
        (candidate) => hashJson(candidate) === hashJson(line),
      );
      telegramCheck(exactLine, "telegram_song_revision_changed", 409);
      return options.referenceAudio(exactLine);
    },
  };
}
