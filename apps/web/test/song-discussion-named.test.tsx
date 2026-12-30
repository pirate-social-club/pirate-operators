import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { CommunityClientConfig, CommunitySessionView, PublicSongView } from "../src/api-contract.ts";

const page = "https://site.eth.limo";
const canonicalOrigin = "https://community.example";
const service = "https://192.0.2.1";
const communityId = "0x" + "1".repeat(64);
const postId = "0x" + "2".repeat(64);
const authorId = "0x" + "3".repeat(64);
const song = {
  manifest: {
    schema: "pirate.community-post/3", postId, authorId, title: "Fixture song",
    language: "en", rating: "general", media: [],
  },
  audioUrl: "/fixture.wav", postUrl: "/#song-" + postId,
} as unknown as PublicSongView;
const boot: CommunityClientConfig = {
  schema: "pirate.community-client-config/1", communityId, canonicalOrigin, apiBase: "/api",
  protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
  memberAccess: { authority: communityId, generation: 2, origins: [page] },
};

const realFetch = globalThis.fetch;
let memberService!: typeof import("../src/live/member-service.ts");
let sessionRecheck!: typeof import("../src/live/session-recheck.ts");
let CommunityPages!: typeof import("../src/shell/community-pages.tsx").CommunityPages;
let createSongVerification!: typeof import("../src/shell/song-verification.tsx").createSongVerification;
let dispose = () => {};

beforeAll(async () => {
  vi.stubGlobal("location", new URL(page));
  const html = document.documentElement;
  html.setAttribute("data-community-id", communityId);
  html.setAttribute("data-member-generation", "2");
  html.setAttribute("data-community-origin", canonicalOrigin);
  html.setAttribute("data-community-service", service);
  window.pirateAddressGuard = (transport, url, init) => transport(url, init);
  memberService = await import("../src/live/member-service.ts");
  sessionRecheck = await import("../src/live/session-recheck.ts");
  ({ CommunityPages } = await import("../src/shell/community-pages.tsx"));
  ({ createSongVerification } = await import("../src/shell/song-verification.tsx"));
  expect(memberService.publicService).toBe(service);
});

afterEach(() => {
  dispose();
  dispose = () => {};
  sessionRecheck.setSessionRecheck(null);
  memberService.forgetNamedSession();
  document.body.replaceChildren();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.stubGlobal("fetch", realFetch);
});

afterAll(() => {
  delete window.pirateAddressGuard;
  const html = document.documentElement;
  for (const field of ["data-community-id", "data-member-generation", "data-community-origin", "data-community-service"])
    html.removeAttribute(field);
  vi.unstubAllGlobals();
});

function seedNamedStorage() {
  sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({
    scope: JSON.stringify([page, communityId, canonicalOrigin, 2, communityId]),
    until: Date.now() + 600_000,
  }));
  sessionStorage.setItem("pirate.named-member.token", "a".repeat(64));
  expect(memberService.configureNamedMember(boot, () => import("../src/live/member-actions.ts"))).toBe(true);
  memberService.resumeNamedSession();
}

test(".eth failed refreshSession after persisted pageshow recovers via bounded recheck without reload", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  seedNamedStorage();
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
      return Response.json({ communityId, generation: 2, expiresInMs: 600_000 });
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
      communityId, postId, viewer: { authorId, access },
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
  const [viewer, setViewer] = createSignal<CommunitySessionView | null>({
    authorId, communityId, csrf: initial!.csrf,
  } as CommunitySessionView);
  let rechecks = 0;
  sessionRecheck.setSessionRecheck(async () => {
    rechecks++;
    const next = await readSession();
    if (next?.csrf) setViewer({ authorId, communityId, csrf: next.csrf } as CommunitySessionView);
  });

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => {
    const verification = createSongVerification("member");
    return <>
      <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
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
});

test("second scan started while .eth marker is rotated still attaches retained lease and aborts on logout", async () => {
  seedNamedStorage();
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url).endsWith("/api/named/session"))
      return Response.json({ communityId, generation: 2, expiresInMs: 600_000 });
    return Response.json({
      communityId, postId, viewer: { authorId, access: "verify" },
      score: 3, viewerVote: null, voteVersion: 0, comments: [], commentCount: 0, nextCursor: null,
    });
  });

  const firstReply = await memberService.memberFetch("/api/session");
  const { csrf: firstCsrf } = (await firstReply.json()) as { csrf: string };
  const [viewer, setViewer] = createSignal<CommunitySessionView | null>({
    authorId, communityId, csrf: firstCsrf,
  } as CommunitySessionView);
  sessionRecheck.setSessionRecheck(async () => {
    const reply = await memberService.memberFetch("/api/session");
    if (reply.ok) {
      const next = (await reply.json()) as { csrf: string };
      setViewer({ authorId, communityId, csrf: next.csrf } as CommunitySessionView);
    }
  });
  const signals: AbortSignal[] = [];
  const cs: string[] = [];
  let finishFirst!: (ok: boolean) => void;
  const verify = vi.fn((scope: { signal: AbortSignal; csrf: string }) => {
    signals.push(scope.signal);
    cs.push(scope.csrf);
    if (signals.length === 1) return new Promise<boolean>(resolve => { finishFirst = resolve; });
    return new Promise<boolean>(() => {});
  });

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => (
    <CommunityPages view="song" hash={"#song-" + postId} name="Community" communityId={communityId}
      feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
      study karaoke publisher={false} canSignIn rewards={false} offers={null}
      session={viewer()} integrations={{ version: 1, verifySongEngagement: verify }}
      context={() => { throw new Error("unexpected feature"); }}
      onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={vi.fn()} />
  ), host);

  const up = () => host.querySelector<HTMLButtonElement>('button[aria-label="Upvote"]');
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  // First scan starts and ends cleanly.
  up()!.click();
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  expect(cs[0]).toBe(firstCsrf);
  finishFirst(false);
  await vi.waitFor(() => expect(up()?.disabled).toBe(false));
  // Rotate .eth marker before starting the SECOND scan.
  memberService.resumeNamedSession();
  expect(memberService.namedChatLease(firstCsrf)).toBeUndefined();
  up()!.click();
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  expect(cs[1]).not.toBe(firstCsrf);
  expect(signals[1]!.aborted).toBe(false);
  memberService.forgetNamedSession();
  expect(signals[1]!.aborted).toBe(true);
});
