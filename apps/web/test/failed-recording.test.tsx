// The host can fail A after the browser has let go of it. A notice must
// never act on B, even on a stale notice, a changed answer or a lost source.
import { File as Upload } from "node:buffer";
import { webcrypto } from "node:crypto";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LiveNotifications } from "../src/live/notifications.tsx";
import { createBrowserMediaStorage } from "../src/media/community-browser-storage.ts";
import { browser } from "../src/media/community-song.fixtures.ts";
import { mediaClient } from "../src/media/client.ts";
import { MediaAttemptController, type MediaAttempt } from "../src/media/media-attempt.ts";

beforeEach(() => {
  const platform = browser().platform();
  vi.stubGlobal("File", Upload);
  vi.stubGlobal("indexedDB", platform.indexedDB);
  Object.defineProperty(navigator, "locks", { configurable: true, value: platform.locks });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "locks");
  vi.unstubAllGlobals();
  localStorage.clear();
});

for (const outcome of ["retained", "expired", "changed", "missing"] as const)
  test(`late failure for A leaves the current draft B alone when A is ${outcome}`, async () => {
    vi.stubGlobal("crypto", webcrypto);
    const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
    const accountId = "member", communityId = "community", csrf = () => "fixture-csrf";
    const at = Date.now() - 60_000, retryUntil = at + 7 * 86_400_000;
    const answer = (id: string, state: string, error?: string) =>
      Response.json({ id, state, error, purpose: "public-feed", canRetry: state === "failed", expiresAt: retryUntil });
    let draft: MediaAttempt | null = null, reservations = 0, late = false;
    const calls: string[] = [];
    const wire: typeof fetch = async (url, init) => {
      const path = String(url), method = init?.method ?? "GET";
      if (path === "/api/notifications")
        return Response.json({ communityId, viewerAuthorId: "author", items: [{ kind: "video_failed", id: a, at, retryUntil, reason: "media_processing_failed" }] });
      calls.push(method + " " + path);
      if (path.startsWith("/api/media/capability?")) return Response.json({ publicPosting: { allowed: true } });
      const headers = new Headers(init?.headers);
      expect(headers.get("x-media-account")).toBe(accountId);
      if (method !== "GET") expect(headers.get("x-csrf-token")).toBe(csrf());
      if (path === "/api/media") return answer(++reservations === 1 ? a : b, "uploading");
      if (path === `/api/media/${a}/upload` || path === `/api/media/${a}/retry`) return answer(a, "queued");
      if (path !== `/api/media/${a}`) throw Error("Unexpected recording");
      if (!late) return answer(a, "queued");
      return answer(outcome === "changed" ? b : a, outcome === "expired" ? "expired" : "failed",
        outcome === "missing" ? "media_source_missing" : "media_processing_failed");
    };
    vi.stubGlobal("fetch", wire);
    const controller = new MediaAttemptController({
      accountId, communityId, client: mediaClient(csrf, wire),
      storage: {
        exclusive: (work) => work(), load: async () => draft,
        save: async (value) => { draft = value; }, remove: async () => { draft = null; },
      },
    });
    const begin = (label: string) => controller.begin({
      file: new Upload([label], label + ".mp4", { type: "video/mp4" }) as unknown as File,
      rating: "general", publicConsent: true, startSample: 0, durationSamples: 480000,
      song: { communityId, songKey: "song", songRevision: 1, audioSha256: "a".repeat(64),
        durationSamples: 960000, title: "Fixture" },
    });
    await begin("A");
    expect((await controller.submit())?.state).toBe("queued");
    expect(await controller.openNew()).toBeNull();
    expect(draft).toBeNull();
    await begin("B");
    const next = controller.current;
    expect(next?.status?.id).toBe(b);
    const storage = createBrowserMediaStorage({ accountId, communityId });
    await storage.exclusive(async () => {
      await storage.load();
      await storage.save(next!);
    });
    late = true;
    calls.length = 0;
    const host = document.createElement("div");
    const props = { communityId, authorId: "author", csrf, mediaAccount: () => accountId };
    const dispose = render(() => <LiveNotifications {...props} />, host);
    const button = (label: string) => [...host.querySelectorAll("button")].find((el) => el.textContent === label);
    try {
      await vi.waitFor(() => expect(host.textContent).toContain("Your video couldn’t be posted."));
      expect(host.textContent).toContain(new Date(retryUntil).toLocaleDateString("en", { month: "short", day: "numeric" }));
      expect(host.querySelector('a[href="/#/publish"]')).toBeNull();
      expect(calls).toEqual([]);
      button("Check recording")!.click();
      const read = `GET /api/media/${a}`;
      if (outcome === "retained") {
        await vi.waitFor(() => expect(button("Try again")).toBeTruthy());
        expect(calls).toEqual([read]);
        button("Try again")!.click();
        await vi.waitFor(() => expect(host.textContent).toContain("Trying again"));
        expect(calls).toEqual([read, `POST /api/media/${a}/retry`]);
      } else {
        await vi.waitFor(() => expect(host.textContent).toContain("This recording is unavailable."));
        expect(button("Try again")).toBeUndefined();
        expect(calls).toEqual([read]);
      }
      expect(await storage.exclusive(storage.load)).toEqual(next);
      expect(draft).toBe(next);
      expect(controller.current).toBe(next);
      expect(await next!.file.text()).toBe("B");
      expect(reservations).toBe(2);
    } finally {
      dispose();
      controller.dispose();
    }
  });

for (const scenario of ["two recordings", "late profile", "account change"] as const)
  test(`failed recording choice stays with its owner and upload with ${scenario}`, async () => {
    const at = Date.now() - 60_000, retryUntil = at + 86_400_000;
    const items = ["First song", "Second song"].map((songTitle, i) => ({
      kind: "video_failed", id: `${i + 1}1111111-1111-4111-8111-111111111111`,
      at, retryUntil, reason: "media_account_inactive", songTitle, uploadedAt: at - (i + 1) * 600_000,
    }));
    let account: string | undefined = scenario === "late profile" ? undefined : "member";
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/notifications") return Response.json({ communityId: "community", viewerAuthorId: "author", items });
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url} ${new Headers(init?.headers).get("x-media-account")}`);
      return Response.json({ id: url.split("/")[3], purpose: "public-feed", expiresAt: retryUntil,
        state: method === "GET" ? "failed" : "queued", canRetry: method === "GET" });
    });
    const host = document.createElement("div");
    const dispose = render(() => <LiveNotifications communityId="community" authorId="author"
      csrf={() => "fixture-csrf"} mediaAccount={() => account} />, host);
    try {
      await vi.waitFor(() => expect(host.querySelectorAll("li")).toHaveLength(2));
      const rows = [...host.querySelectorAll("li")];
      if (scenario === "two recordings") {
        for (const [i, item] of items.entries()) {
          expect(rows[i]!.textContent).toContain(item.songTitle);
          expect(rows[i]!.textContent).toContain(new Date(item.uploadedAt).toLocaleTimeString("en"));
        }
      }
      const selected = rows[1]!, button = () => selected.querySelector("button");
      if (scenario === "late profile") {
        button()!.click();
        expect(calls).toEqual([]);
        account = "member";
        await vi.waitFor(() => expect(button()?.textContent).toBe("Check recording"));
      }
      button()!.click();
      await vi.waitFor(() => expect(button()?.textContent).toBe("Try again"));
      const id = items[1]!.id, read = `GET /api/media/${id} member`;
      expect(calls).toEqual([read]);
      if (scenario === "account change") account = "other";
      button()!.click();
      if (scenario === "account change") {
        await vi.waitFor(() => expect(button()?.textContent).not.toBe("Try again"));
        expect(calls).toEqual([read]);
      } else {
        await vi.waitFor(() => expect(selected.textContent).toContain("Trying again."));
        expect(calls).toEqual([read, `POST /api/media/${id}/retry member`]);
      }
    } finally {
      dispose();
    }
  });

for (const refusal of ["direct", "fallback", "fallback after check", "direct with missing author", "direct with changed author"] as const)
  test(`recording notice respects the composer's retry after a ${refusal} 401`, async () => {
    vi.stubGlobal("crypto", webcrypto);
    const accountId = "member", communityId = "community", authorId = "author", csrf = () => "fixture-csrf";
    const id = "11111111-1111-4111-8111-111111111111", path = `/api/media/${id}`;
    const at = Date.now() - 60_000, retryUntil = at + 86_400_000;
    const answer = (state: string) => Response.json({
      id, state, purpose: "public-feed", canRetry: state === "failed", expiresAt: retryUntil,
      error: state === "failed" ? "media_public_posting_not_permitted" : undefined,
    });
    const calls: string[] = [];
    const direct = refusal.startsWith("direct");
    let fallback = false, refused = false;
    const wire: typeof fetch = async (url, init) => {
      if (url === "/api/notifications") return Response.json({ communityId, viewerAuthorId: authorId,
        items: [{ kind: "video_failed", id, at, retryUntil, reason: "media_public_posting_not_permitted" }] });
      if (String(url).startsWith("/api/media/capability?")) return Response.json({ publicPosting: { allowed: true } });
      if (url === "/api/media") return answer("uploading");
      if (url === path + "/upload") return answer("queued");
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === path + "/retry" && !refused && !direct) {
        fallback = true;
        const signal = init!.signal!;
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      if (fallback || (url === path + "/retry" && !refused)) {
        fallback = false;
        refused = true;
        return Response.json({ error: "session_required" }, { status: 401 });
      }
      return answer(url === path ? "failed" : "queued");
    };
    vi.stubGlobal("fetch", wire);
    const storage = createBrowserMediaStorage({ accountId, communityId });
    const sender = new MediaAttemptController({
      accountId, communityId, storage, currentAuthor: () => authorId, client: mediaClient(csrf, wire, { timeoutMs: 250 }),
    });
    await sender.begin({
      file: new File(["copy"], "copy.mp4", { type: "video/mp4" }),
      rating: "general", publicConsent: true, startSample: 0, durationSamples: 480000,
      song: { communityId, songKey: "song", songRevision: 1, audioSha256: "a".repeat(64),
        durationSamples: 960000, title: "Fixture" },
    });
    expect((await sender.submit())?.state).toBe("queued");
    const read = "GET " + path, post = "POST " + path + "/retry";
    const late = refusal === "fallback after check";
    const refuse = async () => {
      await expect(sender.submit()).rejects.toMatchObject({ status: 401, code: "session_required" });
      sender.dispose();
      expect(calls).toEqual(direct ? [read, post] : [read, post, read]);
      calls.length = 0;
    };
    if (!late) await refuse();
    const host = document.createElement("div");
    const dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId}
      csrf={csrf} mediaAccount={() => accountId} />, host);
    const press = async (label: string) => {
      await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe(label));
      host.querySelector("button")!.click();
    };
    try {
      const identityChanged = direct && refusal !== "direct";
      if (identityChanged) {
        const saved = await storage.exclusive(async () => {
          const record = (await storage.load())!;
          await storage.save({ ...record, authorId: refusal.includes("missing") ? undefined : "other" });
          return record;
        });
        await press("Check recording");
        await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Couldn’t confirm. Check again."));
        expect(calls).toEqual([read]);
        calls.length = 0;
        await storage.exclusive(async () => {
          await storage.load();
          await storage.save(saved);
        });
      }
      await press(identityChanged ? "Couldn’t confirm. Check again." : "Check recording");
      if (late) {
        await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Try again"));
        expect(calls).toEqual([read]);
        calls.length = 0;
        await refuse();
        await press("Try again");
      }
      if (direct) {
        await press("Try again");
        await vi.waitFor(() => expect(host.textContent).toContain("Trying again."));
        expect(calls).toEqual([read, post]);
      } else {
        await press("Couldn’t confirm. Check again.");
        await vi.waitFor(() => {
          expect(calls).toEqual(late ? [read] : [read, read]);
          expect(host.querySelector("button")?.textContent).toBe("Couldn’t confirm. Check again.");
        });
      }
      const copy = await storage.exclusive(storage.load);
      expect(copy).toMatchObject({ pending: direct ? null : "retry", commandDispatched: !direct,
        authenticationHold: true, status: { id }, authorId });
      expect(await copy!.file.text()).toBe("copy");
    } finally {
      dispose();
      sender.dispose();
    }
  });

for (const scenario of ["parked match", "parked after check", "parked without id", "unrelated failed"] as const)
  test(`recording notice fences parked held receipts while keeping unrelated retries safe (${scenario})`, async () => {
    vi.stubGlobal("crypto", webcrypto);
    const a = "11111111-1111-4111-8111-111111111111";
    const b = "22222222-2222-4222-8222-222222222222";
    const c = "33333333-3333-4333-8333-333333333333";
    const noticeId = scenario === "unrelated failed" ? c : a;
    const accountId = "member", communityId = "community", authorId = "author", csrf = () => "fixture-csrf";
    const at = Date.now() - 60_000, retryUntil = at + 7 * 86_400_000;
    const answer = (id: string, state: string, error?: string) =>
      Response.json({ id, state, error, purpose: "public-feed", canRetry: state === "failed", expiresAt: retryUntil });
    const calls: string[] = [];
    let reservations = 0;
    let failA = false;
    const wire: typeof fetch = async (url, init) => {
      const path = String(url), method = init?.method ?? "GET";
      if (path === "/api/notifications")
        return Response.json({
          communityId, viewerAuthorId: authorId,
          items: [{ kind: "video_failed", id: noticeId, at, retryUntil, reason: "media_processing_failed" }],
        });
      calls.push(`${method} ${path}`);
      if (path.startsWith("/api/media/capability?")) return Response.json({ publicPosting: { allowed: true } });
      if (path === "/api/media") return answer(++reservations === 1 ? a : b, "uploading");
      if (path === `/api/media/${a}/upload`) throw new TypeError("lost reply");
      if (path === `/api/media/${b}/upload`) return answer(b, "queued");
      if (path.startsWith("/api/media/feed?"))
        return Response.json({ version: "pirate.community-media/1", items: [], cursor: null });
      if (path === `/api/media/${a}` && method === "GET")
        return answer(a, failA ? "failed" : "queued", failA ? "media_public_consent_required" : undefined);
      if (path === `/api/media/${c}` && method === "GET")
        return answer(c, "failed", "media_processing_failed");
      if (path === `/api/media/${c}/retry` && method === "POST")
        return answer(c, "queued");
      throw new Error(`Unexpected request: ${method} ${path}`);
    };
    vi.stubGlobal("fetch", wire);
    const storage = createBrowserMediaStorage({ accountId, communityId });
    const song = {
      communityId, songKey: "song", songRevision: 1, audioSha256: "a".repeat(64),
      durationSamples: 960000, title: "Fixture",
    };
    const controller = new MediaAttemptController({
      accountId, communityId, storage, currentAuthor: () => authorId, client: mediaClient(csrf, wire),
    });
    const begin = (label: string) => controller.begin({
      file: new Upload([label], `${label}.mp4`, { type: "video/mp4" }) as unknown as File,
      rating: "general", publicConsent: true, startSample: 0, durationSamples: 480000, song,
    });
    await begin("recording-a");
    await expect(controller.submit()).rejects.toThrow("lost reply");
    failA = true;
    const parkNow = async () => {
      await controller.openNew();
      await controller.parkHeld();
      if (scenario === "parked without id") {
        await storage.exclusive(async () => {
          await storage.load();
          const [first] = await storage.held!();
          await storage.settleHeld!(first!.intent.requestId);
          await storage.parkHeld!({ ...first!, status: null });
        });
      }
      await begin("recording-b");
    };
    if (scenario !== "parked after check") {
      await parkNow();
    } else {
      // Simulate a stale server/notice that still offers retry before A is parked.
      await storage.exclusive(async () => {
        const saved = (await storage.load())!;
        await storage.save({ ...saved, pending: null, commandDispatched: false, missing: undefined });
      });
    }
    calls.length = 0;
    const host = document.createElement("div");
    const dispose = render(() => <LiveNotifications communityId={communityId} authorId={authorId}
      csrf={csrf} mediaAccount={() => accountId} />, host);
    const press = async (label: string) => {
      await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe(label));
      host.querySelector("button")!.click();
    };
    try {
      const read = `GET /api/media/${noticeId}`;
      await press("Check recording");
      if (scenario === "unrelated failed") {
        await press("Try again");
        await vi.waitFor(() => expect(host.textContent).toContain("Trying again."));
        expect(calls).toEqual([read, `POST /api/media/${c}/retry`]);
      } else if (scenario === "parked after check") {
        await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Try again"));
        expect(calls).toEqual([read]);
        calls.length = 0;
        await storage.exclusive(async () => {
          const saved = (await storage.load())!;
          await storage.save({ ...saved, missing: true, pending: "upload", commandDispatched: true });
        });
        await parkNow();
        calls.length = 0;
        await press("Try again");
        await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Couldn’t confirm. Check again."));
        expect(calls).toEqual([]);
      } else {
        await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Couldn’t confirm. Check again."));
        expect(calls).toEqual([read]);
      }
      const held = await storage.exclusive(async () => {
        await storage.load();
        return storage.held!();
      });
      expect(held).toHaveLength(1);
    } finally {
      dispose();
      controller.dispose();
    }
  });

for (const [code, message] of [
  ["media_capacity_full_members_stopped", "Only the owner can post videos here right now. Try later."],
  ["media_capacity_full_community", "Too many videos are being posted here. Try later."],
] as const)
  test(`retried video shows the capacity message on HTTP 429 (${code}) and can retry later`, async () => {
    const id = "11111111-1111-4111-8111-111111111111", path = `/api/media/${id}`;
    const at = Date.now() - 60_000, retryUntil = at + 86_400_000;
    const calls: string[] = [];
    let refused = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/notifications")
        return Response.json({
          communityId: "community", viewerAuthorId: "author",
          items: [{ kind: "video_failed", id, at, retryUntil, reason: "media_processing_failed" }],
        });
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (method === "GET" && url === path)
        return Response.json({ id, purpose: "public-feed", state: "failed", canRetry: true, expiresAt: retryUntil });
      if (method === "POST" && url === `${path}/retry`) {
        if (!refused) {
          refused = true;
          return Response.json({ error: code }, { status: 429 });
        }
        return Response.json({ id, purpose: "public-feed", state: "queued", canRetry: false, expiresAt: retryUntil });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    const host = document.createElement("div");
    const dispose = render(() => <LiveNotifications communityId="community" authorId="author"
      csrf={() => "fixture-csrf"} mediaAccount={() => "member"} />, host);
    const press = async (label: string) => {
      await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe(label));
      host.querySelector("button")!.click();
    };
    try {
      await press("Check recording");
      await press("Try again");
      await vi.waitFor(() => {
        expect(host.textContent).toContain(message);
        expect(host.querySelector("button")?.textContent).toBe("Check recording");
      });
      expect(host.textContent).not.toContain("Couldn’t confirm. Check again.");
      expect(calls).toEqual([`GET ${path}`, `POST ${path}/retry`]);
      await press("Check recording");
      await press("Try again");
      await vi.waitFor(() => expect(host.textContent).toContain("Trying again."));
      expect(host.textContent).not.toContain(message);
      expect(calls).toEqual([`GET ${path}`, `POST ${path}/retry`, `GET ${path}`, `POST ${path}/retry`]);
    } finally {
      dispose();
    }
  });
