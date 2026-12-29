import type { AccountSession } from "../packages/community/accounts.ts";
import { exact, insist, jsonBody, text } from "../packages/community/common.ts";
import {
  CHAT_HEADER, CHAT_LENGTH, CHAT_WINDOW, type LiveChatMessage, type LiveChatUpdate,
} from "../packages/community/live-chat.ts";
import type { LiveBroadcastView } from "../packages/community/live.ts";
import { captureExpired, type HostCapture } from "./community-live-health.ts";

type Broadcast = LiveBroadcastView & { hostCapture?: HostCapture };
interface Entry {
  message: LiveChatMessage;
  requestId: string;
  sentAt: number;
}

interface Room {
  postId: string;
  generation: string;
  entries: Entry[];
}

// One active broadcast per community on the installed application worker.
// Only plain data lives here. A restart loses this window, never any media.
const rooms = new WeakMap<D1Database, Map<string, Room>>();

export function closeLiveChat(db: D1Database, broadcast: Pick<Broadcast, "communityId" | "postId">) {
  const sites = rooms.get(db);
  if (sites?.get(broadcast.communityId)?.postId === broadcast.postId) sites.delete(broadcast.communityId);
}

export function forgetChatAuthor(db: D1Database, communityId: string, authorId: string) {
  const room = rooms.get(db)?.get(communityId);
  if (!room || !room.entries.some(e => e.message.authorId === authorId)) return;
  room.entries = room.entries.filter(e => e.message.authorId !== authorId);
  room.generation = crypto.randomUUID();
}

export function chatOpen(broadcast: Broadcast, now: number) {
  return broadcast.state === "live" && !!broadcast.hostCapture && !captureExpired(broadcast.hostCapture, now);
}

export function chatWindow(request: Request, db: D1Database, broadcast: Broadcast): LiveChatUpdate {
  const room = rooms.get(db)?.get(broadcast.communityId);
  if (!room || room.postId !== broadcast.postId || !room.entries.length)
    return { cursor: "start", reset: true, messages: [] };
  const cursor = request.headers.get(CHAT_HEADER);
  const key = (entry: Entry) => room.generation + "." + entry.message.id;
  const last = room.entries.at(-1)!;
  const after = key(last) === cursor ? room.entries.length - 1 : room.entries.findIndex(e => key(e) === cursor);
  return {
    cursor: key(last), reset: after < 0,
    messages: room.entries.slice(after + 1).map(e => e.message),
  };
}

export async function chatInput(request: Request) {
  const body = await jsonBody(request, 2048);
  exact(body, ["requestId", "text"]);
  const requestId = text(body.requestId, 36), value = text(body.text, CHAT_LENGTH).trim();
  insist(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestId) && value.length > 0, "invalid_chat");
  return { requestId, text: value };
}

/** No suspension between the final admission check in the handler and the append.
 * Retry keys belong to the author, and live as long as their message does. */
export function appendChat(
  db: D1Database, broadcast: Broadcast, session: AccountSession,
  profile: { displayName: string | null; avatarRef: string | null },
  input: Awaited<ReturnType<typeof chatInput>>, now: number,
) {
  insist(chatOpen(broadcast, now), "live_chat_closed", 404);
  insist(!broadcast.chatPaused, "live_chat_paused", 409);
  let sites = rooms.get(db);
  if (!sites) rooms.set(db, sites = new Map());
  let room = sites.get(broadcast.communityId);
  if (room?.postId !== broadcast.postId) {
    room = { postId: broadcast.postId, entries: [], generation: crypto.randomUUID() };
    sites.set(broadcast.communityId, room);
  }
  const entries = room.entries, authorId = session.author_id;
  const prior = entries.find(e => e.message.authorId === authorId && e.requestId === input.requestId);
  if (prior) {
    insist(prior.message.text === input.text, "live_chat_conflict", 409);
    return prior.message;
  }
  // Cap the room too, so the last second of traffic fits in this same window.
  const recent = entries.filter(e => now - e.sentAt < 1000);
  insist(recent.length < 20 && !recent.some(e => e.message.authorId === authorId), "live_chat_too_fast", 429);
  const message: LiveChatMessage = {
    id: crypto.randomUUID(), authorId, isHost: session.account_id === broadcast.accountId,
    name: profile.displayName?.trim() ?? "", text: input.text,
    ...(profile.avatarRef?.startsWith("/api/public/") ? { avatar: profile.avatarRef } : {}),
  };
  entries.push({ message, requestId: input.requestId, sentAt: now });
  if (entries.length > CHAT_WINDOW) entries.shift();
  return message;
}
