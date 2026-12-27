import { memberFetch, publicService } from "../live/member-service.ts";

export type Vote = "up" | "down" | null;
interface Score {
  score: number;
  viewerVote: Vote;
  voteVersion: number;
}
export interface Comment extends Score {
  id: string;
  parentId: string | null;
  authorId: string;
  handle: string | null;
  createdAt: number;
  body: string;
  moderation: "delete" | "remove" | null;
}
export interface SongVote extends Score {
  communityId: string;
  postId: string;
  viewer: { authorId: string; access: "verified" | "verify" | "blocked" | "unavailable" } | null;
  participation?: boolean;
}
export interface Thread extends SongVote {
  commentCount: number;
  comments: Comment[];
  nextCursor: string | null;
}
export type Action =
  | { kind: "vote"; commentId: string | null; vote: Vote; version: number }
  | { kind: "comment"; parentId: string | null; body: string }
  | { kind: "delete" | "remove"; commentId: string };
export type Command = Action & { requestId: string; authorId: string; communityId: string };

function validScore(row: Score, anonymous: boolean) {
  return Number.isSafeInteger(row.score) && Number.isSafeInteger(row.voteVersion) && row.voteVersion >= 0 &&
    (row.viewerVote === null || (!anonymous && (row.viewerVote === "up" || row.viewerVote === "down")));
}
function validComment(row: Comment, anonymous: boolean) {
  return validScore(row, anonymous) && typeof row.id === "string" && !!row.id &&
    (row.parentId === null || typeof row.parentId === "string") &&
    typeof row.authorId === "string" && (row.handle == null || typeof row.handle === "string") &&
    Number.isSafeInteger(row.createdAt) && Number.isFinite(new Date(row.createdAt).getTime()) &&
    typeof row.body === "string" &&
    (row.moderation == null || (!anonymous && ["delete", "remove"].includes(row.moderation)));
}

export class DiscussionSessionExpired extends Error {}

async function fetchEngagement(postId: string, authorId: string | undefined, signal: AbortSignal, query: string) {
  const path = `/api/${authorId ? "" : "public/"}posts/${postId}/engagement`;
  const response = await memberFetch(path + query, {
    credentials: authorId ? "same-origin" : "omit", cache: "no-store", redirect: "error", signal,
  }).catch(error => {
    // Older named clients reject unsupported paths before making a request.
    if (publicService && error instanceof Error && error.message === "Community request requires the page origin")
      return undefined;
    throw error;
  });
  // Older services return 405 for an unmounted discussion GET.
  if (!response || response.status === 404 || response.status === 405) return undefined;
  if (authorId && response.status === 401) throw new DiscussionSessionExpired();
  return response;
}

function validateSong(data: SongVote, communityId: string, postId: string, authorId: string | undefined) {
  if (data.communityId !== communityId || data.postId !== postId) throw new Error("Invalid discussion");
  // Another tab can change the session cookie between pages of the same song.
  if (authorId) {
    const viewer = data.viewer?.authorId;
    if (typeof viewer !== "string" || !viewer) throw new Error("Invalid discussion");
    if (viewer !== authorId) throw new DiscussionSessionExpired();
  } else if (data.viewer !== null) throw new Error("Invalid discussion");
  if (!validScore(data, !authorId)) throw new Error("Invalid discussion");
}

export async function readSongVote(
  communityId: string, postId: string, authorId: string | undefined, signal: AbortSignal,
): Promise<SongVote> {
  const response = await fetchEngagement(postId, authorId, signal, "?view=vote");
  if (response?.status !== 200) throw new Error("Song vote unavailable");
  const data: SongVote = await response.json();
  validateSong(data, communityId, postId, authorId);
  // A combined page is never a vote-only response, even with empty comments.
  const fields = ["communityId", "postId", "viewer", "score", "viewerVote", "voteVersion", "participation"];
  if (Object.keys(data).some(key => !fields.includes(key)) ||
      (data.participation !== undefined && (authorId || data.participation !== true)) ||
      (data.viewer ? !["verified", "verify", "blocked", "unavailable"].includes(data.viewer.access) ||
        Object.keys(data.viewer).length !== 2 : data.voteVersion !== 0))
    throw new Error("Invalid song vote");
  return data;
}

export async function readThread(
  communityId: string, postId: string, authorId: string | undefined, signal: AbortSignal, cursor?: string,
): Promise<Thread | "held" | undefined> {
  const response = await fetchEngagement(postId, authorId, signal, cursor ? "?cursor=" + encodeURIComponent(cursor) : "");
  if (!response) return undefined;
  if (response.status === 503) {
    const body = await response.json();
    if (body?.error === "song_discussion_temporarily_unavailable" && Object.keys(body).length === 1) return "held";
  }
  if (!response.ok) throw new Error("Discussion unavailable");
  const data: Thread = await response.json();
  validateSong(data, communityId, postId, authorId);
  if (!Number.isSafeInteger(data.commentCount) || data.commentCount < 0 ||
      !Array.isArray(data.comments) || !data.comments.every(row => validComment(row, !authorId)) ||
      !(data.nextCursor === null || (typeof data.nextCursor === "string" && data.nextCursor)))
    throw new Error("Invalid discussion");
  return data;
}

export type Acknowledgement = "saved" | { commentId: string };

/** Only a matching acknowledgement settles a send. A lost answer leaves the
 * original command intact, including its vote version and request identity. */
export async function sendCommand(
  postId: string, csrf: string, command: Command, signal: AbortSignal,
): Promise<Acknowledgement | false> {
  const response = await memberFetch(`/api/posts/${postId}/engagement`, {
    method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(command),
  });
  if (response.status === 401) throw new DiscussionSessionExpired();
  if (response.status >= 400 && response.status < 500 && response.status !== 408) return false;
  if (response.status !== 200) throw new Error("Missing acknowledgement");
  const result = await response.json();
  if (result.requestId !== command.requestId || !result.targetId || typeof result.targetId !== "string" ||
      (command.kind !== "comment" && result.targetId !== (command.commentId ?? postId)))
    throw new Error("Invalid acknowledgement");
  return command.kind === "comment" ? { commentId: result.targetId } : "saved";
}
