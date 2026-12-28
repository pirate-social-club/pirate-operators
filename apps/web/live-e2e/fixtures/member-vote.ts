import { chromium, expect, type Page } from "@playwright/test";
import { wallet } from "./member-path.ts";

interface Visit {
  service: string;
  pageOrigin: string;
  port: number;
  communityId: string;
  postId: string;
  address: string;
  sign(message: string): Promise<string>;
}
type Receipt = { authorId: string; targetId: string; requestId: string };
interface FirstVisit {
  confirm(launch: string): Promise<void>;
  accepted(receipt: Receipt): Promise<void>;
  restart(receipt: Receipt): Promise<void>;
}

// Observe the loader's real guard. Keep the request headers in the tab.
// Only the explicit controls below send anything outside the ordinary UI.
async function observe(page: Page, action: string, postId: string) {
  await page.evaluate(({ action, postId }) => {
    const guard = window.pirateAddressGuard!;
    if (!guard) throw Error("Missing installed address guard");
    const events: string[] = [];
    let repeat: (() => Promise<{ status: number; data: unknown }>) | undefined;
    Object.assign(window, { voteEvents: events, repeatVote: () => repeat!() });
    window.pirateAddressGuard = async (send, url, init) => {
      const target = String(url);
      if (target !== action && target !== action + "?view=vote") return guard(send, url, init);
      const headers = new Headers(init?.headers);
      if (init?.credentials !== "omit" || init.redirect !== "error" || headers.has("x-csrf-token") ||
          !/^Bearer [0-9a-f]{64}$/.test(headers.get("authorization") ?? ""))
        throw Error("Unexpected named vote transport");
      const command = init.method === "POST" ? JSON.parse(String(init.body)) : undefined;
      const reply = await guard(send, url, init);
      const data = await reply.clone().json();
      if (!command) {
        if (target === action) {
          if (reply.status !== 503 || data.error !== "song_discussion_temporarily_unavailable")
            throw Error("Missing discussion hold");
          events.push("held");
        } else {
          if (!reply.ok || data.viewerVote !== (data.voteVersion ? "up" : null)) throw Error("Invalid vote read");
          events.push(data.viewer.access + "-" + data.voteVersion);
        }
      } else {
        const { verification, ...vote } = command;
        if (!reply.ok) throw Error("Unexpected refusal of UI action");
        events.push(verification ? verification + "-" + data.state : "sent");
        if (!verification && (data.requestId !== vote.requestId || data.targetId !== postId))
          throw Error("Wrong vote receipt");
        if (!verification || verification === "open") {
          // For the negative control strip only the verification step.
          // Replay the actual successful body byte for byte.
          const body = verification ? JSON.stringify(vote) : init.body;
          repeat = async () => {
            // This independent service control must not reuse the UI tap's expired transport.
            const result = await guard(fetch, url, { ...init, body, signal: undefined });
            return { status: result.status, data: await result.json() };
          };
        }
      }
      return reply;
    };
  }, { action, postId });
}

type Observed = Window & {
  voteEvents: string[];
  repeatVote(): Promise<{ status: number; data: unknown }>;
};

export async function visitVote(visit: Visit, first?: FirstVisit) {
  const { pageOrigin, service, port, communityId, postId } = visit;
  const browser = await chromium.launch({ channel: "chrome", args: [
    "--host-resolver-rules=MAP " + new URL(pageOrigin).hostname + " 127.0.0.1:" + port,
  ] });
  try {
    const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
      userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36",
      ignoreHTTPSErrors: true, serviceWorkers: "block" });
    page.setDefaultTimeout(30000);
    await wallet(page, visit);
    const linked = pageOrigin + "/#song-" + postId;
    const action = service + "/api/named/actions/posts/" + postId + "/engagement";
    const guest = service + "/api/public/posts/" + postId + "/engagement";
    const named = service + "/api/named/";
    const logins: string[] = [], commands: Record<string, unknown>[] = [];
    let proofs = 0, held = false;
    page.on("response", response => {
      const url = response.url(), method = response.request().method();
      if (method === "GET" && url.startsWith(service + "/.well-known/pirate-address.json?") && response.ok()) proofs++;
      if (url === guest && method === "GET" && response.status() === 503) held = true;
      if (method !== "POST") return;
      if (url === action) commands.push(response.request().postDataJSON());
      if (url.startsWith(named) && !url.startsWith(named + "actions/") && response.ok())
        logins.push(url.slice(named.length));
    });
    const publicVote = page.waitForResponse(r => r.url() === guest + "?view=vote" && r.request().method() === "GET");
    await page.goto(linked);
    const read = await publicVote;
    expect(read.status()).toBe(200);
    expect(await read.request().headerValue("authorization")).toBeNull();
    expect(await read.json()).toEqual({ communityId, postId, viewer: null, participation: true,
      viewerVote: null, voteVersion: 0, score: first ? 0 : 1 });
    expect(held && proofs > 0).toBe(true);
    const beforeLogin = proofs;
    expect(logins).toEqual([]);
    expect(commands).toEqual([]);
    const up = page.getByRole("button", { name: "Upvote", exact: true }).first();
    await expect(up).toBeEnabled({ timeout: 20000 });
    await observe(page, action, postId);
    const events = () => page.evaluate(() => (window as unknown as Observed).voteEvents);
    const repeat = () => page.evaluate(() => (window as unknown as Observed).repeatVote());
    const session = page.waitForResponse(r => r.url() === named + "session" && r.request().method() === "POST" && r.ok());
    const opened = first && page.waitForResponse(r => r.url() === action && r.request().method() === "POST");
    const pressed = page.waitForResponse(async r => r.url() === action + "?view=vote" &&
      r.request().method() === "GET" && r.ok() && (await r.json()).viewerVote === "up", { timeout: 60000 });
    if (first) await up.tap();
    else {
      // A second Upvote would clear it. Sign in from Home instead.
      await page.goto(pageOrigin + "/#/");
      await page.getByRole("button", { name: "Sign in", exact: true }).first().tap();
    }
    await page.frameLocator('iframe[src^="https://account.megaeth.com"]').getByRole("button").tap();
    const view = await (await session).json();
    expect(view).toMatchObject({ communityId, authenticated: true, generation: 2, mossAddress: visit.address.toLowerCase() });
    const authorId: string = view.authorId;
    expect(authorId).toBeTruthy();
    expect(proofs).toBeGreaterThan(beforeLogin);
    expect(logins.slice(0, 3)).toEqual(["challenge", "verify", "session"]);
    if (first && opened) {
      const pending = await (await opened).json();
      expect(pending.state).toBe("pending");
      await expect(page.getByRole("button", { name: "Open Very.org app" })).toBeVisible({ timeout: 20000 });
      await expect.poll(events, { timeout: 15000 }).toContain("poll-pending");
      expect(await repeat()).toMatchObject({ status: 403, data: { error: "verification_required" } });
      await first.confirm(pending.launchUrl);
    } else {
      await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible({ timeout: 15000 });
      await page.goto(linked);
    }
    expect(await (await pressed).json()).toEqual({ communityId, postId, viewer: { authorId, access: "verified" },
      viewerVote: "up", voteVersion: 1, score: 1 });
    await expect(up).toHaveAttribute("aria-pressed", "true", { timeout: 15000 });
    expect(page.url()).toBe(linked);
    expect(await page.context().cookies(service)).toEqual([]);
    const trace = await events();
    expect(trace.slice(-2)).toEqual(["held", "verified-1"]);
    if (!first) {
      expect(commands).toEqual([]);
      return { authorId };
    }
    expect(trace.filter(step => step !== "poll-pending")).toEqual([
      "held", "verify-0", "open-pending", "poll-complete", "held", "verified-0", "sent", "held", "verified-1",
    ]);
    const requestId = commands[0].requestId;
    expect(typeof requestId).toBe("string");
    const vote = { kind: "vote", commentId: null, vote: "up", version: 0, requestId, communityId, authorId };
    expect(commands[0]).toEqual({ ...vote, verification: "open" });
    expect(commands.at(-1)).toEqual(vote);
    expect(commands.filter(command => command.verification === undefined)).toEqual([vote, vote]);
    for (const command of commands.slice(1, -1))
      if (command.verification !== undefined) expect(command).toEqual({ ...vote, verification: "poll" });
    const receipt = { authorId, requestId: requestId as string, targetId: postId };
    await first.accepted(receipt);
    expect(await repeat()).toEqual({ status: 200, data: { requestId, targetId: postId } });
    await first.restart(receipt);
    expect(await repeat()).toMatchObject({ status: 503, data: { error: "verification_unavailable" } });
    return receipt;
  } finally { await browser.close(); }
}
