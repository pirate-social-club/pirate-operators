// @vitest-environment-options {"url":"https://community.invalid/"}
// A held thread must still allow a first vote. A second tap, a late poll
// after dismissal or an unverified private read must never send it.
import { afterEach, expect, test, vi } from "vitest";

// Use the same cold application mount budget as song-entry.test.tsx.
vi.setConfig({ testTimeout: 60_000 });

const id = (digit: string) => "0x" + digit.repeat(64);
const communityId = id("1"), postId = id("2"), authorId = id("3");
const engagement = "/api/posts/" + postId + "/engagement";
const up = () => document.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
const dialog = () => document.querySelector('[role="dialog"]');
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

test.each(["verified", "verify", "dismiss", "before send", "saved", "uncertain"])("ordinary first vote with held comments — %s", async outcome => {
  vi.resetModules();
  document.body.appendChild(document.createElement("div")).id = "app";
  history.replaceState(null, "", "/#song-" + postId);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
  vi.stubGlobal("scrollTo", vi.fn());
  const posts = [{
    manifest: { schema: "pirate.community-post/3", postId, authorId: id("4"),
      title: "High tide", language: "en", rating: "general" },
    audioUrl: "/api/public/posts/" + postId + "/audio", transactionHash: id("5"),
    postUrl: "/#song-" + postId, practice: { chainId: 6343, postsContract: "0x" + "7".repeat(40) },
  }];
  const events: string[] = [], requests: Record<string, unknown>[] = [];
  const options: RequestInit[] = [];
  let finish!: () => void;
  const poll = new Promise<void>(resolve => { finish = resolve; });
  const back = ["before send", "saved", "uncertain"].includes(outcome);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let interrupted: AbortSignal | null | undefined;
  let completed = false, voted = false;
  const transport: typeof fetch = async (input, init = {}) => {
    switch (String(input)) {
      case "/.well-known/pirate-client.json":
        return Response.json({ schema: "pirate.community-client-config/1", communityId,
          canonicalOrigin: location.origin, apiBase: "/api", protocolVersions: [5],
          defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] });
      case "/api/public/community":
        return Response.json({ communityId, name: "Harbor", posts, livePosts: [] });
      case "/api/feed":
        return Response.json({ schema: "pirate.community-feed/1", communityId, posts });
      case "/api/capabilities":
        return Response.json({ schema: "pirate.community-capabilities/1", signIn: true, policyVersion: "fixture" });
      case "/api/session":
        return Response.json({ authenticated: true, communityId, authorId, csrf: "fixture", expiresInMs: 60_000,
          mossAddress: "0x" + "6".repeat(40), creator: null, pendingConnection: null,
          publicResults: "unavailable", publisher: false });
      case engagement + "?view=vote": {
        options.push(init);
        const access = completed && (outcome === "verified" || back) ? "verified" : "verify";
        events.push(access);
        if (back && completed && !interrupted && (outcome === "before send" || requests.length === 3)) {
          interrupted = init.signal;
          // Ignore abort and contradict the newer read, including its vote version.
          await delayed;
          return Response.json({ communityId, postId, viewer: { authorId, access },
            score: voted ? 0 : 1, viewerVote: voted ? null : "up", voteVersion: 9 });
        }
        return Response.json({ communityId, postId, viewer: { authorId, access },
          score: voted ? 1 : 0, viewerVote: voted ? "up" : null, voteVersion: voted ? 1 : 0 });
      }
      case engagement: {
        options.push(init);
        if (init.method !== "POST") {
          events.push("held");
          return Response.json({ error: "song_discussion_temporarily_unavailable" }, { status: 503 });
        }
        const command = JSON.parse(String(init.body));
        requests.push(command);
        events.push(command.verification ?? "send");
        if (command.verification === "open") return Response.json({ state: "pending",
          launchUrl: "veros://verify?" + new URLSearchParams({
            sessionId: "offline", key: btoa("0".repeat(32)), action: "verify",
          }) });
        if (command.verification === "poll") {
          await poll; // Deliberately return a late success even after cancellation.
          completed = true;
          return Response.json({ state: "complete" });
        }
        if (command.verification === "cancel") return Response.json({ state: "cancelled" });
        if (outcome === "uncertain" && !interrupted) throw new Error("Lost vote response");
        voted = true;
        return Response.json({ requestId: command.requestId, targetId: postId });
      }
      default: return Response.json({}, { status: 404 });
    }
  };
  vi.stubGlobal("fetch", transport);
  dispose = (await import("../src/live/entry.tsx")).disposeApplication;
  await soon(() => expect(up()?.disabled).toBe(false));
  expect(events.slice(-2)).toEqual(["held", "verify"]);
  expect(requests).toEqual([]);
  expect(dialog()).toBeNull();
  const button = up()!;
  button.click();
  button.click();
  await soon(() => expect(dialog()?.textContent).toContain("Open Very.org app"));
  const command = { kind: "vote", vote: "up", commentId: null, version: 0, communityId, authorId,
    requestId: requests[0]!.requestId };
  expect(command.requestId).toEqual(expect.any(String));
  const steps = [{ ...command, verification: "open" }, { ...command, verification: "poll" }];
  expect(requests).toEqual(steps);
  if (outcome === "dismiss") {
    [...dialog()!.querySelectorAll("button")].find(item => item.textContent.trim() === "Back")!.click();
    await soon(() => expect(up()?.disabled).toBe(false));
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(requests).toEqual([...steps, { ...command, verification: "cancel" }]);
  } else {
    finish();
    if (back) {
      await soon(() => expect(interrupted?.aborted).toBe(false));
      const sent = outcome === "before send" ? steps : [...steps, command];
      expect(requests).toEqual(sent);
      const retry = () => [...document.querySelectorAll("button")].find(item => item.textContent.trim() === "Retry comments");
      for (const type of ["pagehide", "pageshow"])
        window.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
      await soon(() => expect(retry()?.disabled).toBe(false));
      expect(interrupted?.aborted).toBe(true);
      expect(up()).toBeNull();
      const receipt = outcome === "saved" ? "Change saved. " : outcome === "uncertain" ? "Couldn’t confirm your change. " : "";
      expect(document.body.textContent).toContain(receipt + "Couldn’t load comments.");
      const count = events.length;
      retry()!.click();
      await soon(() => expect(up()?.disabled).toBe(false));
      expect(events.slice(count)).toEqual(["held", "verified"]);
      release();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(up()?.getAttribute("aria-pressed")).toBe(String(outcome === "saved"));
      expect(requests).toEqual(sent);
      if (outcome === "uncertain") {
        expect(document.body.textContent).toContain("Couldn’t confirm your change.");
        up()!.click();
        await soon(() => expect(up()?.getAttribute("aria-pressed")).toBe("true"));
        expect(requests).toEqual([...sent, ...steps, command]);
      }
    } else if (outcome === "verified") {
      await soon(() => expect(up()?.getAttribute("aria-pressed")).toBe("true"));
      expect(events.slice(-7)).toEqual(["open", "poll", "held", "verified", "send", "held", "verified"]);
      expect(requests).toEqual([...steps, command]);
    } else {
      await soon(() => expect(document.body.textContent).toContain("Couldn’t verify your account."));
      expect(events.slice(-4)).toEqual(["open", "poll", "held", "verify"]);
      expect(requests).toEqual(steps);
    }
  }
  await soon(() => expect(dialog()).toBeNull());
  expect(document.querySelector('input[aria-label="Add a comment"]')).toBeNull();
  for (const init of options) {
    expect(init).toMatchObject({ mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error" });
    if (init.method === "POST") expect(new Headers(init.headers).get("x-csrf-token")).toBe("fixture");
  }
});
