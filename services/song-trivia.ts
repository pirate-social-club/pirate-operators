import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { validTrivia, type SongTrivia } from "../packages/community/song-trivia.ts";
import { publicSongs, type PublicReadPorts } from "./community-public.ts";
import { songChange } from "./song-changes.ts";

export interface GeniusService {
  fetch(request: Request): Promise<Response>;
}

// Separate ranges keep each tick proportional to outstanding work, even
// after a community has accumulated years of finished quizzes.
const pendingPrefix = (community: string) => "waitingTrivia:" + community + ":";
const settledPrefix = (community: string) => "songTrivia:" + community + ":";
interface Pending {
  state: "waiting";
  generation: number;
  attempts: number;
  due: number;
}
interface Ready {
  state: "ready";
  title: string;
  artist: string;
  transactionHash: string;
  quiz: SongTrivia;
}
type Work = Pending | Ready | { state: "skipped" };

function call(service: GeniusService, path: "status" | "generate", body?: object) {
  return service.fetch(new Request("https://trivia.internal/" + path, {
    method: "POST", body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(body ? 15_000 : 1_000),
  }));
}

// Publication is already acknowledged. Only check local configuration here.
// As with song corrections, use the existing installed key/value table.
export async function queueTrivia(db: D1Database, service: GeniusService, community: string, jobs: readonly string[]) {
  const status = await call(service, "status");
  if (!status.ok) return;
  const { connected, generation } = await status.json() as { connected: boolean; generation: number };
  if (connected !== true || !Number.isSafeInteger(generation) || generation <= 0) return;
  const pending: Pending = { state: "waiting", generation, attempts: 0, due: 0 };
  await db.batch(jobs.map(job => db.prepare(
    `INSERT OR IGNORE INTO karaoke_state(key,value)
     SELECT ?||m.post_id,? FROM publication_jobs j JOIN media_submissions m ON m.submission_id=j.submission_id
     WHERE j.job_id=? AND j.phase='published'
       AND NOT EXISTS (SELECT 1 FROM karaoke_state WHERE key=?||m.post_id)`,
  ).bind(pendingPrefix(community), JSON.stringify(pending), job, settledPrefix(community))));
}

async function visible(db: D1Database, config: CommunityConfig, reads: PublicReadPorts, postId: string) {
  const change = await songChange(db, config.communityId, postId);
  if (change.withdrawnAt || !change.artist?.trim()) return;
  const [record] = await publicSongs(db, config, reads, postId);
  if (!record) return null;
  return { title: change.title ?? record.post.title, artist: change.artist, transactionHash: record.transactionHash };
}

// Claim one item per maintenance tick. A crash leaves a timed lease. The final
// compare-and-set prevents a late reply from overwriting a newer attempt.
export async function prepareTrivia(db: D1Database, service: GeniusService, config: CommunityConfig, reads: PublicReadPorts, now: number) {
  const from = pendingPrefix(config.communityId);
  const row = await db.prepare(
    `SELECT key,value FROM karaoke_state WHERE key>=? AND key<?
       AND json_extract(value,'$.state')='waiting' AND json_extract(value,'$.due')<=?
       ORDER BY json_extract(value,'$.due'),key LIMIT 1`,
  ).bind(from, from.slice(0, -1) + ";", now).first<{ key: string; value: string }>();
  if (!row) return;
  const postId = row.key.slice(from.length);
  const update = async (before: string, after: string, finished = false) =>
    (await db.prepare("UPDATE karaoke_state SET key=?, value=? WHERE key=? AND value=?")
      .bind(finished ? settledPrefix(config.communityId) + postId : row.key, after, row.key, before).run()).meta.changes;
  const job = JSON.parse(row.value) as Pending;
  const lease = JSON.stringify({ ...job, attempts: job.attempts + 1, due: now + 120_000 });
  if (!await update(row.value, lease)) return;
  let result: Work = { state: "skipped" };
  try {
    const song = await visible(db, config, reads, postId);
    // The chain index can lag a newly confirmed publication.
    if (song === null) throw Error("song_proof_pending");
    if (song && job.attempts < 4) {
      const response = await call(service, "generate", {
        generation: job.generation, title: song.title, artist: song.artist,
      });
      if (response.status !== 204) {
        if (!response.ok) throw Error("genius_unavailable");
        const quiz: unknown = await response.json();
        if (!validTrivia(quiz)) throw Error("genius_quiz_invalid");
        result = { state: "ready", ...song, quiz };
      }
    }
  } catch {
    if (job.attempts < 3)
      result = { ...job, attempts: job.attempts + 1, due: now + 60_000 * 2 ** job.attempts };
  }
  await update(lease, JSON.stringify(result), result.state !== "waiting");
}

export async function readTrivia(db: D1Database, config: CommunityConfig, reads: PublicReadPorts, postId: string) {
  const value = await db.prepare("SELECT value FROM karaoke_state WHERE key IN (?,?)")
    .bind(pendingPrefix(config.communityId) + postId, settledPrefix(config.communityId) + postId).first<string>("value");
  if (!value) return null;
  const row = JSON.parse(value) as Work;
  if (row.state === "skipped") return null;
  const song = await visible(db, config, reads, postId);
  if (!song) return null;
  if (row.state === "waiting") return "waiting";
  return row.transactionHash === song.transactionHash && row.title === song.title && row.artist === song.artist &&
    validTrivia(row.quiz) ? row.quiz : null;
}
