import { createSignal } from "solid-js";
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";

const service = "https://service.invalid";
const postId = "0x" + "a".repeat(64);
const video = { id: "clip", playbackUrl: "/api/media/clip/playback" };
const audio = `/api/public/posts/${postId}/audio`;
const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
  Response.json({ apiBase: "https://other.invalid" }),
);

afterEach(() => {
  document.documentElement.removeAttribute("data-community-service");
  history.replaceState(null, "", "/");
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetModules();
  send.mockClear();
});

async function load(origin?: string) {
  if (origin !== undefined)
    document.documentElement.setAttribute("data-community-service", origin);
  vi.stubGlobal("fetch", send);
  return import("../src/live/api.ts");
}

test("ordinary member reads and writes keep their page paths and credential modes", async () => {
  history.replaceState(null, "", "/?service=https://other.invalid");
  localStorage.setItem("community-service", service);
  const { get, post } = await load();
  const { mediaClient } = await import("../src/media/client.ts");
  const { publicPlaybackAccess } = await import("../src/shell/playback-access.ts");
  await get("/api/session");
  await get("/api/feed");
  await post("/api/auth/challenge", {});
  await mediaClient(() => "").feed("next");
  expect(send.mock.calls.map(([path, init]) => [path, init?.credentials, init?.mode])).toEqual([
    ["/api/session", "same-origin", "same-origin"],
    ["/api/feed", "same-origin", "same-origin"],
    ["/api/auth/challenge", "same-origin", "same-origin"],
    ["/api/media/feed?cursor=next", "omit", "same-origin"],
  ]);
  const { videoReportLink } = await import("../src/live/member-service.ts");
  expect(videoReportLink(video)).toBe(location.origin + video.playbackUrl);
  expect(publicPlaybackAccess(audio).playback_url).toBe(location.origin + audio);
  expect(() => publicPlaybackAccess(service + audio)).toThrow();
  for (const path of [service + "/api/session", "//other.invalid/api/session", "/\\other.invalid/api/feed"])
    await expect(post(path, {})).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(4);
});

test("the static destination stays fixed across answers, paths, storage and later markup", async () => {
  const { get } = await load(service);
  await get("/.well-known/pirate-client.json");
  document.documentElement.setAttribute("data-community-service", "https://other.invalid");
  history.replaceState(null, "", "/?service=https://other.invalid#song-" + postId);
  localStorage.setItem("community-service", "https://other.invalid");
  const { mediaClient } = await import("../src/media/client.ts");
  const { publicPlaybackAccess } = await import("../src/shell/playback-access.ts");
  await get("/api/feed");
  await get("/api/public/songs?after=" + postId);
  await get("/api/public/posts/" + postId);
  await get("/api/public/posts/" + postId + "/proof");
  await mediaClient(() => "").feed("one/two");
  expect(send.mock.calls.map(([path]) => path)).toEqual([
    service + "/.well-known/pirate-client.json",
    service + "/api/feed",
    service + "/api/public/songs?after=" + postId,
    service + "/api/public/posts/" + postId,
    service + "/api/public/posts/" + postId + "/proof",
    service + "/api/media/feed?cursor=one%2Ftwo",
  ]);
  for (const [, init] of send.mock.calls)
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
  const { videoReportLink } = await import("../src/live/member-service.ts");
  expect(videoReportLink(video)).toBe(location.origin + "/#video-" + video.id);
  expect(publicPlaybackAccess(audio, postId).playback_url).toBe(service + audio);
  for (const input of [service + audio, "https://other.invalid" + audio, audio + "?extra", "/api/session"])
    expect(() => publicPlaybackAccess(input, postId)).toThrow();
  expect(() => publicPlaybackAccess(audio, "0x" + "b".repeat(64))).toThrow();
});

// Anybody can open the .eth page. The Handshake address needs a browser that knows it.
test.each([undefined, service])("a shared link uses the page the server names, only on the site itself — %s", async origin => {
  await load(origin);
  const { keepShareOrigin, loadShareOrigin, shareLink } = await import("../src/live/member-service.ts");
  const page = "https://community.eth.gateway.invalid", own = location.origin;
  const links = () => ["/#song-" + postId, "/posts/first-show", location.origin + "/?lang=ar#/community"].map(shareLink);
  const at = (base: string) => [base + "/#song-" + postId, base + "/posts/first-show", base + "/?lang=ar#/community"];
  expect(links()).toEqual(at(own));
  const caps = { shareOrigin: page };
  expect(keepShareOrigin(caps)).toBe(caps);
  expect(links()).toEqual(at(origin ? own : page));
  keepShareOrigin({});
  expect(links()).toEqual(at(own));
  if (!origin) send.mockResolvedValueOnce(Response.json(caps));
  await loadShareOrigin();
  expect(send.mock.calls.map(([path]) => path)).toEqual(origin ? [] : ["/api/capabilities/opening"]);
  expect(links()).toEqual(at(origin ? own : page));
  if (!origin) send.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
  await loadShareOrigin();
  expect(links()).toEqual(at(origin ? own : page));
});

// Returning a generic status at headers would lose the distinction between
// a missing song and a gateway 404, or a policy conflict and a missing clip.
test("a packed public refusal keeps its structured code when the body arrives", async () => {
  document.documentElement.setAttribute("data-community-origin", "https://community.eth");
  try {
    const { get } = await load(service);
    const { mediaClient } = await import("../src/media/client.ts");
    send.mockResolvedValueOnce(Response.json({ error: "public_song_not_found" }, { status: 404 }));
    await expect(get("/api/public/posts/" + postId)).rejects.toMatchObject({
      status: 404, code: "public_song_not_found",
    });
    send.mockResolvedValueOnce(Response.json({ error: "dance_private_configuration_changed" }, { status: 409 }));
    await expect(mediaClient(() => "").linked("00000000-0000-4000-8000-000000000001")).rejects.toMatchObject({
      status: 409, code: "dance_private_configuration_changed",
    });
  } finally {
    document.documentElement.removeAttribute("data-community-origin");
  }
});

const song = "/api/public/posts/" + postId;
const triviaPaths = [song + "/trivia", "/private/trivia/" + postId];

test("an anonymous alternate refuses public and private trivia before fetch", async () => {
  const { get } = await load(service);
  await get(song + "/proof");
  expect(send).toHaveBeenCalledWith(service + song + "/proof", expect.objectContaining({ credentials: "omit" }));
  expect(new Headers(send.mock.calls[0]![1]?.headers).has("authorization")).toBe(false);
  for (const path of triviaPaths) await expect(get(path)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

test("the phone classifies proof and karaoke as public reads but refuses both trivia paths", async () => {
  const { phoneRead } = await import("../../../packages/community/phone-reads.ts");
  for (const path of [song + "/proof", song + "/karaoke"]) expect(phoneRead(path)).toBe("json");
  for (const path of triviaPaths) expect(phoneRead(path)).toBeUndefined();
});

test("an alternate gets no private reads, writes, disguised paths or private headers", async () => {
  const { get, post, putAudio } = await load(service);
  const { mediaClient } = await import("../src/media/client.ts");
  const file = new File([], "empty");
  for (const path of [
    "/api/session", "/api/profile/owner", "/api/rewards/wallet", "/api/public/unknown",
    `/api/public/authors/${postId}`, `/api/public/authors/${postId}/activity?limit=20`,
    "/api/live/posts", `/api/live/payer/live-invite/${postId.slice(2)}`, "/api/public/live-post/open-broadcast",
    "/api/feed?extra", "/api/media/feed?cursor=one&extra", "/api/public/posts/../session",
    "/app/assets/code.js", "/#song-" + postId, "//other.invalid/api/feed", service + "/api/feed",
  ]) await expect(get(path)).rejects.toThrow();
  for (const name of ["authorization", "x-csrf-token", "x-media-account", "cookie"])
    await expect(get("/api/feed", { headers: { [name]: "refuse" } })).rejects.toThrow();
  await expect(post("/api/feed", {})).rejects.toThrow();
  await expect(post("/api/auth/challenge", {})).rejects.toThrow();
  await expect(putAudio("/api/uploads/draft/audio", file, "")).rejects.toThrow();
  await expect(mediaClient(() => "").upload("draft", file)).rejects.toThrow();
  const { shellFixture } = await import("./media-community-shell-fixture.ts");
  const { captureCommunityOwner } = await import("../src/media/community-contracts.ts");
  const { communityHttp } = await import("../src/media/community-http.ts");
  const { context } = shellFixture(location.origin);
  const owner = captureCommunityOwner(() => context);
  await expect(communityHttp(owner)("/api/uploads", { method: "POST", body: "{}" })).rejects.toThrow();
  owner.dispose();
  expect(send).not.toHaveBeenCalled();
});

test.each(["", "http://service.invalid", "//service.invalid", service + "/", service + "?a", service + "#b"])(
  "invalid declaration %s cannot silently fall back to the page",
  async (origin) => {
    await expect(load(origin).then((api) => api.get("/api/session"))).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  },
);

test("an open page retries a missed renewal within its lease and stops when closed or expired", async () => {
  vi.useFakeTimers();
  try {
    const policy = await import("../src/live/member-service.ts");
    const renew = vi.fn().mockRejectedValueOnce(new TypeError("offline")).mockResolvedValue(undefined);
    const ended = vi.fn();
    const close = policy.keepNamedSession(600_000, renew, ended);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(renew).toHaveBeenCalledTimes(2);
    close();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(ended).not.toHaveBeenCalled();
    const disconnected = vi.fn().mockRejectedValue(new TypeError("offline"));
    policy.keepNamedSession(600_000, disconnected, ended);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ended).toHaveBeenCalledTimes(1);
    const count = disconnected.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(disconnected).toHaveBeenCalledTimes(count);
  } finally {
    vi.useRealTimers();
  }
});

test("a refused application stream restarts its pieces, a lost final body repeats just the last one", async () => {
  const { postFromPage } = await import("../src/live/member-actions.ts");
  const tab = { token: "a".repeat(64), marker: "fixture", until: Date.now() + 60_000 };
  const file = new Blob([new Uint8Array(2097153)], { type: "audio/mpeg" });
  const parts: string[] = [];
  const transport: typeof fetch = async (_, init) => {
    parts.push(new Headers(init?.headers).get("x-pirate-upload")!);
    if (parts.length === 1 || parts.length === 3) return new Response(null, { status: 204 });
    if (parts.length === 2) return Response.json({ error: "temporary" }, {
      status: 503, headers: { "x-pirate-upload-restart": "1" },
    });
    if (parts.length === 4) return new Response(new ReadableStream({
      start(stream) { stream.error(new TypeError("truncated")); },
    }));
    return Response.json({ uploaded: true });
  };
  window.pirateAddressGuard = (send, url, init) => send(url, init);
  try {
    const reply = await postFromPage(service, "/api/uploads/11111111-1111-4111-8111-111111111111/audio", {
      method: "PUT", body: file, headers: { "x-csrf-token": tab.marker },
    }, transport, tab, () => tab);
    expect(await reply.json()).toEqual({ uploaded: true });
    const id = parts[0]!.split(" ")[0];
    expect(parts).toEqual([0, 2097152, 0, 2097152, 2097152].map(offset => [id, offset, file.size].join(" ")));
  } finally { delete window.pirateAddressGuard; }
});

test("named chat reads keep only a cursor, and a declined preflight still returns ordinary Live metadata", async () => {
  document.documentElement.setAttribute("data-member-generation", "2");
  document.documentElement.setAttribute("data-community-id", postId);
  window.pirateAddressGuard = (send, url, init) => send(url, init);
  try {
    await load(service);
    const { liveFetch } = await import("../src/live/member-live.ts");
    const path = "/api/public/live/" + postId;
    send.mockRejectedValueOnce(new TypeError("declined chat preflight"));
    const response = await liveFetch(path, { headers: { "x-live-chat": "start", authorization: "private" } });
    expect(response.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, init] of send.mock.calls) {
      expect(url).toBe(service + path);
      expect(init).toMatchObject({ credentials: "omit", mode: "cors", redirect: "error", cache: "no-store" });
    }
    expect(Object.fromEntries(new Headers(send.mock.calls[0]![1]?.headers))).toEqual({ "x-live-chat": "start" });
    expect([...new Headers(send.mock.calls[1]![1]?.headers)]).toEqual([]);
    await liveFetch(path, { headers: { "x-live-chat": "start" } });
    expect(send).toHaveBeenCalledTimes(3);
    expect([...new Headers(send.mock.calls[2]![1]?.headers)]).toEqual([]);
  } finally {
    delete window.pirateAddressGuard;
    document.documentElement.removeAttribute("data-member-generation");
    document.documentElement.removeAttribute("data-community-id");
  }
});

test("a named chat Send queued at the address guard cannot leave under a replacement account or an expired lease", async () => {
  const { postFromPage } = await import("../src/live/member-actions.ts");
  const tab = { token: "a".repeat(64), marker: "fixture", until: Date.now() + 60_000 };
  let current: typeof tab | undefined = tab;
  const attempt = () => postFromPage(service, "/api/live-chat/" + postId, {
    method: "POST", headers: { "content-type": "application/json", "x-csrf-token": tab.marker, "x-live-chat": "start" },
    body: JSON.stringify({ requestId: crypto.randomUUID(), text: "Queued" }),
  }, send, tab, () => current);
  let checks = 0;
  try {
    for (const replace of [() => { current = { ...tab }; }, () => { current = undefined; }, () => { tab.until = 0; }]) {
      current = tab;
      window.pirateAddressGuard = async (transport, path, options) => {
        checks++;
        await Promise.resolve();
        replace();
        return transport(path, options);
      };
      await expect(attempt()).rejects.toThrow();
    }
    expect(checks).toBe(3);
    expect(send).not.toHaveBeenCalled();
  } finally { delete window.pirateAddressGuard; }
});

function namedBoot(page: string, canonicalOrigin: string) {
  const boot: import("../src/api-contract.ts").CommunityClientConfig = {
    schema: "pirate.community-client-config/1", communityId: postId, canonicalOrigin, apiBase: "/api",
    protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
    memberAccess: { authority: postId, generation: 2, origins: [page] },
  };
  sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({
    scope: JSON.stringify([page, postId, canonicalOrigin, 2, postId]), until: Date.now() + 60000,
  }));
  sessionStorage.setItem("pirate.named-member.token", "a".repeat(64));
  return boot;
}

test("a confirmed named tab can read uploads but cannot send either trivia request", async () => {
  const page = "https://member.invalid", canonicalOrigin = "https://community.invalid";
  vi.stubGlobal("location", new URL(page));
  const html = document.documentElement;
  html.setAttribute("data-community-id", postId);
  html.setAttribute("data-member-generation", "2");
  html.setAttribute("data-community-origin", canonicalOrigin);
  window.pirateAddressGuard = (transport, url, init) => transport(url, init);
  try {
    const { get } = await load(service);
    const { configureNamedMember, resumeNamedSession } = await import("../src/live/member-service.ts");
    expect(configureNamedMember(namedBoot(page, canonicalOrigin), () => import("../src/live/member-actions.ts"))).toBe(true);
    resumeNamedSession();
    send.mockResolvedValueOnce(Response.json({ communityId: postId, generation: 2, expiresInMs: 60000 }));
    expect(await get("/api/session")).toMatchObject({ csrf: expect.any(String) });
    send.mockClear();
    await get("/api/uploads");
    expect(send.mock.calls[0]![0]).toBe(service + "/api/named/actions/uploads");
    expect(new Headers(send.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer " + "a".repeat(64));
    for (const path of [song + "/proof", song + "/karaoke"]) {
      await get(path);
      const [url, init] = send.mock.calls.at(-1)!;
      expect(url).toBe(service + path);
      expect(init?.credentials).toBe("omit");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
    }
    for (const path of triviaPaths) await expect(get(path)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    delete window.pirateAddressGuard;
    sessionStorage.clear();
    for (const field of ["data-community-id", "data-member-generation", "data-community-origin"])
      html.removeAttribute(field);
  }
});

test.each(["logout", "address loss", "replacement", "removed grant", "expired grant", "refused session"] as const)(
  "a confirmed tab cancels named chat on %s but keeps it through renewal and confirmed Back", async change => {
    const page = "https://site.eth.limo", canonicalOrigin = "https://community.example";
    vi.stubGlobal("location", new URL(page));
    const html = document.documentElement;
    html.setAttribute("data-community-id", postId);
    html.setAttribute("data-member-generation", "2");
    html.setAttribute("data-community-origin", canonicalOrigin);
    html.setAttribute("data-community-service", "https://192.0.2.1");
    window.pirateAddressGuard = (transport, url, init) => transport(url, init);
    try {
      const { configureNamedMember, memberFetch, namedChatLease, resumeNamedSession } =
        await import("../src/live/member-service.ts");
      const boot = namedBoot(page, canonicalOrigin);
      expect(configureNamedMember(boot)).toBe(true);
      const read = async () => {
        const response = await memberFetch("/api/session", {}, async () =>
          Response.json({ communityId: postId, generation: 2, expiresInMs: 60000 }));
        return (await response.json()).csrf as string;
      };
      const first = await read(), signal = namedChatLease(first)!.signal;
      expect(await read()).toBe(first);
      resumeNamedSession();
      expect(namedChatLease(first)).toBeUndefined();
      const marker = await read();
      expect(marker).not.toBe(first);
      expect(namedChatLease(marker)!.signal).toBe(signal);
      expect(signal.aborted).toBe(false);
      if (change === "logout") {
        await memberFetch("/api/logout", { method: "POST", body: "{}",
          headers: { "content-type": "application/json", "x-csrf-token": marker } }, async () => Response.json({}));
      } else if (change === "address loss") window.dispatchEvent(new Event("pirate-address-lost"));
      else if (change === "replacement") {
        sessionStorage.setItem("pirate.named-member.token", "b".repeat(64));
        resumeNamedSession();
      } else if (change === "expired grant") {
        const stored = JSON.parse(sessionStorage.getItem("pirate.named-member.scope")!);
        sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ ...stored, until: Date.now() - 1 }));
        resumeNamedSession();
      } else if (change === "refused session") {
        resumeNamedSession();
        await memberFetch("/api/session", {}, async () => new Response(null, { status: 401 }));
      } else configureNamedMember({ ...boot, memberAccess: undefined });
      expect(signal.aborted).toBe(true);
      expect(namedChatLease(marker)).toBeUndefined();
    } finally {
      delete window.pirateAddressGuard;
      sessionStorage.clear();
      vi.unstubAllGlobals();
      for (const field of ["data-community-id", "data-member-generation", "data-community-origin"])
        html.removeAttribute(field);
    }
  });

test(".eth failed refreshSession after persisted pageshow recovers via bounded recheck without reload", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const page = "https://site.eth.limo", canonicalOrigin = "https://community.example";
  const authorId = "0x" + "3".repeat(64);
  const html = document.documentElement;
  vi.stubGlobal("location", new URL(page));
  html.setAttribute("data-community-id", postId);
  html.setAttribute("data-member-generation", "2");
  html.setAttribute("data-community-origin", canonicalOrigin);
  html.setAttribute("data-community-service", "https://192.0.2.1");
  window.pirateAddressGuard = (transport, url, init) => transport(url, init);
  let dispose = () => {};
  try {
    const memberService = await import("../src/live/member-service.ts");
    const sessionRecheck = await import("../src/live/session-recheck.ts");
    const { CommunityPages } = await import("../src/shell/community-pages.tsx");
    const { createSongVerification } = await import("../src/shell/song-verification.tsx");
    expect(memberService.configureNamedMember(namedBoot(page, canonicalOrigin), () => import("../src/live/member-actions.ts"))).toBe(true);
    let sessionMode: "ok" | "502" = "ok";
    let sessionCalls = 0, pollComplete = false, access: "verify" | "verified" = "verify", voted = false;
    const writes: unknown[] = [];
    const key = "A".repeat(43) + "=";
    const launchUrl = "veros://verify?" + new URLSearchParams({ sessionId: "eth-recheck", key, action: "verify" });
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/named/session")) {
        sessionCalls++;
        if (sessionMode === "502") return new Response(null, { status: 502 });
        return Response.json({ communityId: postId, generation: 2, expiresInMs: 600_000 });
      }
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (body.verification === "open") return Response.json({ state: "pending", launchUrl });
        if (body.verification === "poll") return Response.json(pollComplete ? { state: "complete" } : { state: "pending" });
        if (body.verification === "cancel") return Response.json({ state: "cancelled" });
        writes.push(body);
        voted = true;
        return Response.json({ requestId: body.requestId, targetId: postId });
      }
      return Response.json({
        communityId: postId, postId, viewer: { authorId, access },
        score: voted ? 21 : 20, viewerVote: voted ? "up" : null, voteVersion: voted ? 1 : 0,
        comments: [], commentCount: 0, nextCursor: null,
      });
    });
    const readSession = async () => {
      const reply = await memberService.memberFetch("/api/session");
      if (!reply.ok) return null;
      return (await reply.json()) as { csrf: string };
    };
    const initial = await readSession();
    expect(initial?.csrf).toBeTruthy();
    const [viewer, setViewer] = createSignal<import("../src/api-contract.ts").CommunitySessionView | null>({
      authorId, communityId: postId, csrf: initial!.csrf,
    } as import("../src/api-contract.ts").CommunitySessionView);
    let rechecks = 0;
    sessionRecheck.setSessionRecheck(async () => {
      rechecks++;
      const next = await readSession();
      if (next?.csrf) setViewer({ authorId, communityId: postId, csrf: next.csrf } as import("../src/api-contract.ts").CommunitySessionView);
    });
    const song = {
      manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Fixture song", language: "en", rating: "general", media: [] },
      audioUrl: "/fixture.wav", postUrl: "/#song-" + postId,
    };
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => {
      const verification = createSongVerification("member");
      return <>
        <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={postId}
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study karaoke publisher={false} canSignIn rewards={false} offers={null}
          session={viewer()} integrations={{ version: 1, verifySongEngagement: verification.verify }}
          context={() => { throw new Error("unexpected feature"); }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
        <verification.Sheet />
      </>;
    }, host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    up()!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    // While the marker matches the lease, normal polls never trigger session recheck.
    await vi.advanceTimersByTimeAsync(4500);
    expect(rechecks).toBe(0);
    // Persisted pageshow rotates session.marker while refreshSession fails (502), leaving props.session.csrf stale.
    sessionMode = "502";
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    memberService.resumeNamedSession();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(rechecks).toBeGreaterThanOrEqual(1);
    expect(viewer()!.csrf).toBe(initial!.csrf);
    // Recovery: /api/named/session succeeds -> marker updates under same lease -> poll and vote finish without reload.
    sessionMode = "ok";
    access = "verified";
    pollComplete = true;
    await vi.advanceTimersByTimeAsync(12_000);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(viewer()!.csrf).not.toBe(initial!.csrf);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    expect(host.textContent).toContain("21");
    expect(sessionCalls).toBeGreaterThanOrEqual(3);
  } finally {
    dispose();
    document.body.replaceChildren();
    vi.useRealTimers();
    delete window.pirateAddressGuard;
    sessionStorage.clear();
    vi.unstubAllGlobals();
    for (const field of ["data-community-id", "data-member-generation", "data-community-origin"])
      html.removeAttribute(field);
  }
});

test("second scan started while .eth marker is rotated still attaches retained lease and aborts on logout", async () => {
  const page = "https://site.eth.limo", canonicalOrigin = "https://community.example";
  const authorId = "0x" + "3".repeat(64);
  const html = document.documentElement;
  vi.stubGlobal("location", new URL(page));
  html.setAttribute("data-community-id", postId);
  html.setAttribute("data-member-generation", "2");
  html.setAttribute("data-community-origin", canonicalOrigin);
  html.setAttribute("data-community-service", "https://192.0.2.1");
  window.pirateAddressGuard = (transport, url, init) => transport(url, init);
  let dispose = () => {};
  try {
    const memberService = await import("../src/live/member-service.ts");
    const sessionRecheck = await import("../src/live/session-recheck.ts");
    const { CommunityPages } = await import("../src/shell/community-pages.tsx");
    expect(memberService.configureNamedMember(namedBoot(page, canonicalOrigin), () => import("../src/live/member-actions.ts"))).toBe(true);
    vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/api/named/session"))
        return Response.json({ communityId: postId, generation: 2, expiresInMs: 600_000 });
      return Response.json({
        communityId: postId, postId, viewer: { authorId, access: "verify" },
        score: 3, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
      });
    });
    const firstReply = await memberService.memberFetch("/api/session");
    const { csrf: firstCsrf } = (await firstReply.json()) as { csrf: string };
    const [viewer, setViewer] = createSignal<import("../src/api-contract.ts").CommunitySessionView | null>({
      authorId, communityId: postId, csrf: firstCsrf,
    } as import("../src/api-contract.ts").CommunitySessionView);
    sessionRecheck.setSessionRecheck(async () => {
      const reply = await memberService.memberFetch("/api/session");
      if (reply.ok) {
        const next = (await reply.json()) as { csrf: string };
        setViewer({ authorId, communityId: postId, csrf: next.csrf } as import("../src/api-contract.ts").CommunitySessionView);
      }
    });
    const signals: AbortSignal[] = [];
    const verify = vi.fn((scope: { signal: AbortSignal }) => {
      signals.push(scope.signal);
      return new Promise<boolean>(() => {});
    });
    const song = {
      manifest: { schema: "pirate.community-post/3", postId, authorId, title: "Fixture song", language: "en", rating: "general", media: [] },
      audioUrl: "/fixture.wav", postUrl: "/#song-" + postId,
    };
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => (
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={postId}
        feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
        study karaoke publisher={false} canSignIn rewards={false} offers={null}
        session={viewer()} integrations={{ version: 1, verifySongEngagement: verify }}
        context={() => { throw new Error("unexpected feature"); }}
        onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
    ), host);
    const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
    await vi.waitFor(() => expect(up()?.disabled).toBe(false));
    memberService.resumeNamedSession();
    expect(memberService.namedChatLease(firstCsrf)).toBeUndefined();
    up()!.click();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);
    memberService.forgetNamedSession();
    expect(signals[0]!.aborted).toBe(true);
  } finally {
    dispose();
    document.body.replaceChildren();
    delete window.pirateAddressGuard;
    sessionStorage.clear();
    vi.unstubAllGlobals();
    for (const field of ["data-community-id", "data-member-generation", "data-community-origin"])
      html.removeAttribute(field);
  }
});
