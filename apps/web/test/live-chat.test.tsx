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

function pendingReply() {
  let finish!: (response: Response) => void;
  const answer = new Promise<Response>(resolve => { finish = resolve; });
  return { answer, finish };
}

test.each(["send", "end"] as const)("the final host poll retires chat when %s answers first", async firstReply => {
  vi.useFakeTimers();
  const send = pendingReply(), end = pendingReply();
  const http = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ broadcast, chat: start }))
    .mockReturnValueOnce(send.answer)
    .mockReturnValueOnce(end.answer);
  vi.stubGlobal("fetch", http);
  const host = hostChat({ csrf: () => "token", signIn: vi.fn() });
  stop.push(host.dispose);
  host.onGoLive({ postId });
  await vi.advanceTimersByTimeAsync(1);
  const posting = host.chat.send("Hi");
  await vi.advanceTimersByTimeAsync(2000);
  expect(http).toHaveBeenCalledTimes(3);
  const accept = () => send.finish(Response.json({ message: second, chat: next }));
  const close = () => end.finish(Response.json({ broadcast: { ...broadcast, state: "ended" } }));
  if (firstReply === "send") {
    accept();
    expect(await posting).toBe("sent");
    close();
  } else {
    close();
    await vi.advanceTimersByTimeAsync(1);
    accept();
    expect(await posting).toBe("failed");
  }
  await vi.advanceTimersByTimeAsync(5000);
  flush();
  expect(host.chat.messages()).toEqual([]);
  expect(await host.chat.send("Too late")).toBe("failed");
  expect(http).toHaveBeenCalledTimes(3);
});

test("a previous host send and end cannot change the next broadcast", async () => {
  vi.useFakeTimers();
  const send = pendingReply(), end = pendingReply();
  const following = { ...broadcast, postId: "0x" + "2".repeat(64) };
  const http = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ broadcast, chat: start }))
    .mockReturnValueOnce(send.answer)
    .mockReturnValueOnce(end.answer)
    .mockResolvedValueOnce(Response.json({ broadcast: following, chat: { ...start, messages: [] } }))
    .mockResolvedValueOnce(Response.json({ message: first, chat: start }));
  vi.stubGlobal("fetch", http);
  const host = hostChat({ csrf: () => "token", signIn: vi.fn() });
  stop.push(host.dispose);
  host.onGoLive({ postId });
  await vi.advanceTimersByTimeAsync(1);
  const posting = host.chat.send("Hi");
  await vi.advanceTimersByTimeAsync(2000);
  host.onGoLive(following);
  await vi.advanceTimersByTimeAsync(1);
  expect(await host.chat.send("Hello")).toBe("sent");
  expect(http.mock.calls[4][0]).toBe("/api/live-chat/" + following.postId);
  end.finish(Response.json({ broadcast: { ...broadcast, state: "ended" } }));
  send.finish(Response.json({ message: second, chat: next }));
  expect(await posting).toBe("failed");
  await vi.advanceTimersByTimeAsync(1);
  flush();
  expect(host.chat.messages().map(m => m.id)).toEqual(["1"]);
});

test.each(["replacement", "logout", "room"] as const)("named chat cancels a pending private reply on %s", async change => {
  const late = pendingReply(), lease = new AbortController();
  let marker = "first";
  const transport = vi.fn<typeof fetch>().mockReturnValueOnce(late.answer);
  const chat = createLiveChat({ csrf: () => marker, signIn: vi.fn() }, undefined, {
    fetch: transport, lease: () => ({ signal: lease.signal, until: Date.now() + 60000 }),
  });
  const leave = watchLiveChat({ postId }, chat);
  stop.push(leave);
  await readPublicLiveBroadcast(postId, async () => Response.json({ broadcast, chat: start }));
  flush();
  const result = chat.send("Hi");
  expect(transport).toHaveBeenCalledOnce();
  const signal = transport.mock.calls[0]![1]!.signal!;
  expect(signal.aborted).toBe(false);
  if (change === "room") chat.clear();
  else {
    marker = change === "logout" ? "" : "second";
    lease.abort();
  }
  expect(signal.aborted).toBe(true);
  late.finish(Response.json({ message: second, chat: next }));
  expect(await result).toBe("failed");
  flush();
  expect(chat.messages().map(m => m.id)).toEqual(change === "room" ? [] : ["1"]);
});

test("only a confirmed return to the same named login can reuse a lost Send", async () => {
  let marker = "original", confirmed = marker, owner = new AbortController();
  const post = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("reply lost"));
  const chat = createLiveChat({ csrf: () => marker, signIn: vi.fn() }, undefined, {
    fetch: post, lease: key => key === confirmed ? { signal: owner.signal, until: Date.now() + 60000 } : undefined,
  });
  stop.push(watchLiveChat({ postId }, chat));
  await readPublicLiveBroadcast(postId, async () => Response.json({ broadcast, chat: start }));
  flush();
  expect(await chat.send("Hi")).toBe("failed");
  confirmed = "restored";
  expect(await chat.send("Hi")).toBe("failed");
  expect(post).toHaveBeenCalledOnce();
  marker = confirmed;
  expect(await chat.send("Hi")).toBe("failed");
  owner.abort();
  owner = new AbortController();
  confirmed = marker = "replacement";
  expect(post).toHaveBeenCalledTimes(2);
  expect(await chat.send("Hi")).toBe("failed");
  const ids = post.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).requestId);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

test("409 live_chat_paused shows pause immediately without losing sign-in, and sends after reopening (viewer and host)", async () => {
  vi.useFakeTimers();
  const signIn = vi.fn();
  const token = "steady-token";

  // Viewer path: send during the 2 s window before the next poll sees chatPaused.
  const viewer = createLiveChat({ csrf: () => token, signIn });
  stop.push(watchLiveChat({ postId }, viewer));
  await readPublicLiveBroadcast(postId, async () => Response.json({ broadcast, chat: start }));
  flush();
  expect(viewer.paused()).toBe(false);
  expect(viewer.access()).toBe("ready");

  const viewerFetch = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "live_chat_paused" }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ message: second, chat: next }));
  vi.stubGlobal("fetch", viewerFetch);

  expect(await viewer.send("Still here")).toBe("paused");
  flush();
  expect(viewer.paused()).toBe(true);
  expect(viewer.access()).toBe("ready");
  expect(signIn).not.toHaveBeenCalled();

  // Reopen arrives on poll; same session sends without signing in again.
  await readPublicLiveBroadcast(postId, async () => Response.json({ broadcast, chat: start }));
  flush();
  expect(viewer.paused()).toBe(false);
  expect(await viewer.send("Still here")).toBe("sent");
  expect(viewer.access()).toBe("ready");

  // Host path: send during the 2 s poll interval after pause, then reopen on poll, then send.
  let pollCount = 0;
  const hostFetch = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.startsWith("/api/live-chat/")) {
      return pollCount < 2
        ? Response.json({ error: "live_chat_paused" }, { status: 409 })
        : Response.json({ message: second, chat: next });
    }
    pollCount++;
    return Response.json({ broadcast, chat: start });
  });
  vi.stubGlobal("fetch", hostFetch);
  const host = hostChat({ csrf: () => token, signIn });
  stop.push(() => host.dispose());
  host.onGoLive({ postId });
  await vi.advanceTimersByTimeAsync(0);
  flush();
  expect(host.chat.paused()).toBe(false);
  expect(await host.chat.send("Host note")).toBe("paused");
  flush();
  expect(host.chat.paused()).toBe(true);
  expect(host.chat.access()).toBe("ready");

  // Next 2 s poll sees reopened chat; host sends cleanly without re-signing in.
  await vi.advanceTimersByTimeAsync(2000);
  flush();
  expect(host.chat.paused()).toBe(false);
  expect(await host.chat.send("Host note")).toBe("sent");
  expect(host.chat.access()).toBe("ready");
  expect(signIn).not.toHaveBeenCalled();
});
