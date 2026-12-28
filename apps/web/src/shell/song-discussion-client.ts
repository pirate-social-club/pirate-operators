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
  canRemoveOthers?: boolean;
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
/** A palm scan that can no longer succeed: refused by Very.org, or over. */
export class ScanEnded extends Error {
  readonly refused: boolean;
  constructor(refused: boolean) { super("Scan ended"); this.refused = refused; }
}

type RequestScope = { signal: AbortSignal; current?: () => boolean };

// memberFetch invokes this transport after loading the named client, confirming
// the address and checking the tab. A timer may still be asleep on resume.
export function discussionTransport(request: RequestScope, send = fetch): typeof fetch {
  return (input, options) => {
    request.signal.throwIfAborted();
    if (request.current && !request.current()) throw new Error("Discussion action expired");
    return send(input, options);
  };
}

async function fetchEngagement(postId: string, authorId: string | undefined, request: RequestScope, query: string) {
  const path = `/api/${authorId ? "" : "public/"}posts/${postId}/engagement`;
  const response = await memberFetch(path + query, {
    credentials: authorId ? "same-origin" : "omit", cache: "no-store", redirect: "error", signal: request.signal,
  }, request.current ? discussionTransport(request) : undefined).catch(error => {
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
  communityId: string, postId: string, authorId: string | undefined, request: RequestScope,
): Promise<SongVote | "held"> {
  const response = await fetchEngagement(postId, authorId, request, "?view=vote");
  if (response && await heldThread(response)) return "held";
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

async function heldThread(response: Response) {
  if (response.status !== 503) return false;
  const body = await response.json();
  return body?.error === "song_discussion_temporarily_unavailable" && Object.keys(body).length === 1;
}

export async function readThread(
  communityId: string, postId: string, authorId: string | undefined, request: RequestScope, cursor?: string,
): Promise<Thread | "held" | undefined> {
  const response = await fetchEngagement(postId, authorId, request, cursor ? "?cursor=" + encodeURIComponent(cursor) : "");
  if (!response) return undefined;
  if (await heldThread(response)) return "held";
  if (!response.ok) throw new Error("Discussion unavailable");
  const data: Thread = await response.json();
  validateSong(data, communityId, postId, authorId);
  if (!Number.isSafeInteger(data.commentCount) || data.commentCount < 0 ||
      !Array.isArray(data.comments) || !data.comments.every(row => validComment(row, !authorId)) ||
      !(data.nextCursor === null || (typeof data.nextCursor === "string" && data.nextCursor)))
    throw new Error("Invalid discussion");
  // A receipt or a row from another page cannot grant current moderator access.
  data.canRemoveOthers = !!authorId && data.viewer?.access === "verified" && data.canRemoveOthers === true;
  return data;
}

export type Removal = Extract<Command, { kind: "delete" | "remove" }>;
export function isRemoval(command: Command): command is Removal {
  return command.kind === "delete" || command.kind === "remove";
}

export type CommentVote = Extract<Command, { kind: "vote" }> & { commentId: string };
export function isCommentVote(command: Command): command is CommentVote {
  return command.kind === "vote" && command.commentId !== null;
}

export type ReceiptCommand = Removal | CommentVote;
export function isReceiptCommand(command: Command): command is ReceiptCommand {
  return isRemoval(command) || isCommentVote(command);
}

export async function readReceipt(
  postId: string, command: ReceiptCommand, request: RequestScope,
): Promise<boolean | "held"> {
  const { requestId, kind, commentId, communityId, authorId } = command;
  const query = command.kind === "vote"
    ? new URLSearchParams({
        receipt: requestId, kind, commentId, vote: command.vote ?? "null",
        version: String(command.version), communityId, authorId,
      })
    : new URLSearchParams({ receipt: requestId, kind, commentId, communityId, authorId });
  try {
    const response = await fetchEngagement(postId, authorId, request, "?" + query);
    if (response && await heldThread(response)) return "held";
    if (response?.status !== 200) return false;
    const data = await response.json();
    const matched = data?.requestId === requestId && data.targetId === commentId && data.kind === kind &&
      data.communityId === communityId && data.postId === postId && data.authorId === authorId;
    if (command.kind === "vote")
      return matched && data.vote === command.vote && data.version === command.version &&
        Object.keys(data).length === 8;
    return matched && Object.keys(data).length === 6;
  } catch (error) {
    if (error instanceof DiscussionSessionExpired) throw error;
    // A failed lookup cannot settle a command or prevent a fresh thread read.
    return false;
  }
}

export function readRemoval(postId: string, command: Removal, request: RequestScope) {
  return readReceipt(postId, command, request);
}

export type ReplyCommand = Extract<Command, { kind: "comment" }> & { parentId: string };
export function isReplyCommand(command: Command): command is ReplyCommand {
  return command.kind === "comment" && command.parentId !== null;
}

async function bodyDigest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return "0x" + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function readReplyReceipt(
  postId: string, command: ReplyCommand, request: RequestScope,
): Promise<{ commentId: string } | false | "held"> {
  const { requestId, kind, parentId, body, communityId, authorId } = command;
  try {
    const bodyHash = await bodyDigest(body);
    request.signal.throwIfAborted();
    if (request.current && !request.current()) return false;
    const query = new URLSearchParams({ receipt: requestId, kind, parentId, bodyHash, communityId, authorId });
    const response = await fetchEngagement(postId, authorId, request, "?" + query);
    if (response && await heldThread(response)) return "held";
    if (response?.status !== 200) return false;
    const data = await response.json();
    const matched = data?.requestId === requestId && data.kind === kind && data.parentId === parentId &&
      data.bodyHash === bodyHash && data.communityId === communityId && data.postId === postId &&
      data.authorId === authorId && typeof data.targetId === "string" && /^[0-9a-f]{64}$/.test(data.targetId) &&
      Object.keys(data).length === 8;
    return matched ? { commentId: data.targetId } : false;
  } catch (error) {
    if (error instanceof DiscussionSessionExpired) throw error;
    // A failed lookup cannot settle a command or prevent a fresh thread read.
    return false;
  }
}

export type Acknowledgement = "saved" | { commentId: string };

/** The server refused a comment for frequency and saved nothing for it. It names
 * the seconds until a place can open, so `until` follows this device's clock. */
export class CommentWait extends Error {
  readonly until: number;
  constructor(until: number) { super("Too many comments"); this.until = until; }
}
export async function commentWait(response: Response) {
  if (response.status !== 429) return;
  const refusal = await response.json().catch(() => undefined);
  if (refusal?.error === "song_comments_too_fast" && Number.isSafeInteger(refusal.retryAfter) && refusal.retryAfter > 0)
    return new CommentWait(Date.now() + refusal.retryAfter * 1000);
}

/** Only a matching acknowledgement settles a send. A lost answer leaves the
 * original command intact, including its vote version and request identity.
 * A CommentWait says that no receipt existed when the server answered. */
export async function sendCommand(
  postId: string, csrf: string, command: Command, request: RequestScope, dispatch: typeof fetch,
): Promise<Acknowledgement | CommentWait | false> {
  const response = await memberFetch(`/api/posts/${postId}/engagement`, {
    method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal: request.signal,
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(command),
  }, discussionTransport(request, dispatch));
  if (response.status === 401) throw new DiscussionSessionExpired();
  if (response.status === 429 && command.kind === "comment") return await commentWait(response) ?? false;
  if (response.status >= 400 && response.status < 500 && response.status !== 408) return false;
  if (response.status !== 200) throw new Error("Missing acknowledgement");
  const result = await response.json();
  if (result.requestId !== command.requestId || !result.targetId || typeof result.targetId !== "string" ||
      (command.kind !== "comment" && result.targetId !== (command.commentId ?? postId)))
    throw new Error("Invalid acknowledgement");
  return command.kind === "comment" ? { commentId: result.targetId } : "saved";
}
