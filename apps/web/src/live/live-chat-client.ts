import { createSignal } from "solid-js";
import {
  CHAT_HEADER, CHAT_LENGTH, CHAT_WINDOW, type LiveChatMessage, type LiveChatUpdate,
} from "../../../../packages/community/live-chat.ts";
import type { PublicLiveBroadcastView } from "../../../../packages/community/live.ts";
import { readPublicLiveBroadcast } from "../media/live-client.ts";
import { fallbackUserName } from "../shell/fallback-name.ts";
import { recheckSessionOn401 } from "./session-recheck.ts";

export interface ChatAuth {
  csrf: () => string;
  signIn: () => void;
  signingIn?: () => boolean;
}

function valid(update: unknown): update is LiveChatUpdate {
  const value = update as Partial<LiveChatUpdate> | undefined;
  return typeof value?.cursor === "string" && /^[a-z0-9.-]{1,80}$/.test(value.cursor) &&
    typeof value.reset === "boolean" && Array.isArray(value.messages) && value.messages.length <= CHAT_WINDOW &&
    value.messages.every(m => m && typeof m.id === "string" && typeof m.authorId === "string" &&
      typeof m.name === "string" && typeof m.text === "string" && typeof m.isHost === "boolean" &&
      (m.avatar === undefined || (typeof m.avatar === "string" && m.avatar.startsWith("/api/public/"))));
}

export function createLiveChat(auth: ChatAuth, watching?: () => string | undefined) {
  const [messages, setMessages] = createSignal<LiveChatMessage[]>([], { ownedWrite: true });
  const [rejected, setRejected] = createSignal("");
  let post = "", cursor = "start", revision = 0, sending = false;
  let room = 0;
  let retry: { token: string; text: string; requestId: string } | undefined;
  function access(): "signing-in" | "ready" | "signed-out" {
    if (auth.signingIn?.()) return "signing-in";
    const token = auth.csrf();
    return token && rejected() !== token ? "ready" : "signed-out";
  }
  function clear() {
    revision++;
    room++;
    post = "";
    sending = false;
    retry = undefined;
    cursor = "start";
    setMessages([]);
  }
  function apply(update: LiveChatUpdate) {
    cursor = update.cursor;
    if (!update.reset && !update.messages.length) return;
    setMessages(previous => {
      const merged = new Map((update.reset ? [] : previous).map(m => [m.id, m]));
      for (const m of update.messages)
        merged.set(m.id, m.name ? m : { ...m, name: fallbackUserName(m.authorId) });
      return [...merged.values()].slice(-CHAT_WINDOW);
    });
  }

  // A send's reply includes everything since our cursor. Don't allow a
  // slower poll to overwrite it, but always make an end invalidate a send.
  function read(stillPolling?: () => boolean) {
    const at = ++revision, currentRoom = room;
    return { cursor, receive(broadcast: PublicLiveBroadcastView, update: unknown) {
      if (currentRoom !== room) return;
      // The host stops polling at End. A newer send can replace a delta,
      // but it cannot replace this last notice for the same broadcast.
      if (broadcast.state === "ended") {
        if (post === broadcast.postId) clear();
        return;
      }
      if (at !== revision || (stillPolling && !stillPolling())) return;
      if (broadcast.state !== "live" || !/^0x[0-9a-f]{64}$/.test(broadcast.postId) || !valid(update)) return clear();
      if (post !== broadcast.postId) {
        clear();
        if (!update.reset) return;
        post = broadcast.postId;
      }
      if (!sending) apply(update);
    } };
  }
  async function send(raw: string): Promise<"sent" | "failed" | "too-fast"> {
    const text = raw.trim(), token = auth.csrf(), target = post, currentRoom = room;
    const expected = watching?.();
    if (expected && expected !== target) return "failed";
    if (!target || !text || text.length > CHAT_LENGTH || sending || access() !== "ready") return "failed";
    sending = true;
    try {
      if (retry?.token !== token || retry.text !== text)
        retry = { token, text, requestId: crypto.randomUUID() };
      const response = await fetch("/api/live-chat/" + target, {
        method: "POST", mode: "same-origin", credentials: "same-origin", signal: AbortSignal.timeout(8000),
        headers: { "content-type": "application/json", "x-csrf-token": token, [CHAT_HEADER]: cursor },
        body: JSON.stringify({ requestId: retry.requestId, text }),
      });
      if (currentRoom !== room) return "failed";
      if (response.status === 429) return "too-fast";
      if (response.status === 401 || response.status === 403) {
        setRejected(token);
        void recheckSessionOn401();
      }
      if (!response.ok) return "failed";
      const reply = await response.json() as { message?: LiveChatMessage; chat?: unknown };
      if (room !== currentRoom || !valid(reply.chat) || !reply.message?.id || auth.csrf() !== token) return "failed";
      const accepted = (m: LiveChatMessage) => m.id === reply.message!.id;
      if (!reply.chat.messages.some(accepted) && (reply.chat.reset || !messages().some(accepted))) return "failed";
      revision++;
      apply(reply.chat);
      retry = undefined;
      return "sent";
    } catch {
      // Keep the request id if the service accepted it and the reply was lost.
      return "failed";
    } finally {
      if (currentRoom === room) sending = false;
    }
  }
  return { messages, access, signIn: () => auth.signIn(), send, read, clear };
}

export function hostChat(auth: ChatAuth) {
  const chat = createLiveChat(auth);
  let current: { postId: string; pause: () => void } | undefined;
  function dispose() {
    current?.pause();
    current = undefined;
    chat.clear();
  }
  function onGoLive({ postId }: { postId: string }) {
    // A capture owns its poll. The post owns any Send in flight and its retry ID.
    current?.pause();
    if (current?.postId !== postId) chat.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paused = false;
    const capture = { postId, pause() {
      paused = true;
      clearTimeout(timer);
    } };
    current = capture;
    const reader = { read: () => chat.read(() => !paused) };
    async function poll() {
      const view = await readPublicLiveBroadcast(postId, fetch, reader).catch(() => undefined);
      if (!paused && view?.state !== "ended") timer = setTimeout(poll, 2000);
    }
    void poll();
    return (reason?: "interrupted") => {
      if (current !== capture) return;
      if (reason === "interrupted") capture.pause();
      else dispose();
    };
  }
  return { chat, onGoLive, dispose };
}
