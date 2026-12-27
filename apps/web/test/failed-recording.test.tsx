// The host can fail A after the browser has let go of it. A notice must
// never act on B, even on a stale notice, a changed answer or a lost source.
import { File as Upload } from "node:buffer";
import { webcrypto } from "node:crypto";
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { LiveNotifications } from "../src/live/notifications.tsx";
import { mediaClient } from "../src/media/client.ts";
import { MediaAttemptController, type MediaAttempt } from "../src/media/media-attempt.ts";

afterEach(() => {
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
        return Response.json({ communityId, items: [{ kind: "video_failed", id: a, at, retryUntil, reason: "media_processing_failed" }] });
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
      if (url === "/api/notifications") return Response.json({ items });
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
