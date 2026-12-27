// Real metadata and chat clients. Stand in only for the HTTP service.
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { createLiveChat, hostChat } from "../src/live/live-chat-client.ts";
import {
  readPublicLiveBroadcast, readPublicLivePostBySlug, watchLiveChat,
} from "../src/media/live-client.ts";

const postId = "0x" + "1".repeat(64);
const broadcast = { postId, state: "live" };
const first = { id: "1", authorId: "viewer", name: "", text: "Hello", isHost: false };
const second = { ...first, id: "2", authorId: "host", name: "host.example", text: "Hi", isHost: true };
const start = { messages: [first], reset: true, cursor: "a.1" };
const next = { messages: [second], reset: false, cursor: "a.2" };
const stop: (() => void)[] = [];
afterEach(() => {
  while (stop.length) stop.pop()!();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("watch reads stay public, opt in only on this link and survive malformed chat", async () => {
  let token = "";
  const signIn = vi.fn();
  const chat = createLiveChat({ csrf: () => token, signIn });
  const cursors: (string | null)[] = [];
  const http = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    expect(headers.has("x-csrf-token")).toBe(false);
    cursors.push(headers.get("x-live-chat"));
    return Response.json({ broadcast, chat: cursors.length === 3 ? { messages: [null] } : start });
  });
  const leave = watchLiveChat({ slug: "show" }, chat);
  stop.push(leave);
  await readPublicLiveBroadcast(postId, http);
  await readPublicLivePostBySlug("show", http);
  flush();
  expect(chat.messages()[0].name).toMatch(/^User /);
  expect(chat.access()).toBe("signed-out");
  expect(await chat.send("Hi")).toBe("failed");
  chat.signIn();
  expect(signIn).toHaveBeenCalledOnce();
  token = "token";
  expect(chat.access()).toBe("ready");
  expect(await readPublicLivePostBySlug("show", http)).toEqual(broadcast);
  leave();
  await readPublicLivePostBySlug("show", http);
  expect(cursors).toEqual([null, "start", "a.1", null]);
});

test("manual retry uses one request id, handles reordered reads, and clears on end", async () => {
  let token = "token";
  const chat = createLiveChat({ csrf: () => token, signIn: vi.fn() });
  stop.push(watchLiveChat({ postId }, chat));
  const read = (body: unknown) => readPublicLiveBroadcast(postId, async () => Response.json(body));
  await read({ broadcast, chat: start });
  let release!: (response: Response) => void;
  const delayed = readPublicLiveBroadcast(postId, () => new Promise<Response>(resolve => { release = resolve; }));
  const http = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("reply lost"))
    .mockResolvedValueOnce(Response.json({ message: second, chat: next }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", http);
  expect(await chat.send("Hi")).toBe("failed");
  expect(await chat.send("Hi")).toBe("sent");
  const [path, options] = http.mock.calls[0];
  expect(path).toBe("/api/live-chat/" + postId);
  expect(new Headers(options?.headers).get("x-csrf-token")).toBe(token);
  expect(options?.body).toEqual(http.mock.calls[1][1]?.body);
  release(Response.json({ broadcast, chat: start }));
  await delayed;
  await read({ broadcast, chat: next });
  flush();
  expect(chat.messages().map(m => m.id)).toEqual(["1", "2"]);
  expect(await chat.send("Again")).toBe("too-fast");
  expect(await chat.send("Again")).toBe("failed");
  flush();
  expect(chat.access()).toBe("signed-out");
  token = "fresh";
  expect(chat.access()).toBe("ready");
  await read({ broadcast, chat: { ...start, cursor: "b.1" } });
  flush();
  expect(chat.messages().map(m => m.id)).toEqual(["1"]);
  await read({ broadcast: { ...broadcast, state: "ended" } });
  flush();
  expect(chat.messages()).toEqual([]);
  expect(await chat.send("Again")).toBe("failed");
  expect(http).toHaveBeenCalledTimes(4);
});

test("the host can join after a failed read and stops polling after end", async () => {
  vi.useFakeTimers();
  const http = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("preparing"))
    .mockResolvedValueOnce(Response.json({ broadcast, chat: start }))
    .mockResolvedValueOnce(Response.json({ broadcast: { ...broadcast, state: "ended" } }));
  vi.stubGlobal("fetch", http);
  const host = hostChat({ csrf: () => "token", signIn: vi.fn() });
  stop.push(host.dispose);
  expect(http).not.toHaveBeenCalled();
  host.onGoLive({ postId });
  await vi.advanceTimersByTimeAsync(2100);
  flush();
  expect(host.chat.messages()[0].id).toBe("1");
  await vi.advanceTimersByTimeAsync(8000);
  flush();
  expect(host.chat.messages()).toEqual([]);
  expect(http).toHaveBeenCalledTimes(3);
});
