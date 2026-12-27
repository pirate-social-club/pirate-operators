// @vitest-environment-options {"url":"https://member.invalid/"}
// A named session alone cannot certify the publication. The reader must
// discard even a successful body when the grant or tab changes mid-read.
import { render } from "@solidjs/web";
import { createSignal, flush, onCleanup, Show } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import type { SongBoardAdmission } from "../src/live/member-song-board.ts";

const id = (digit: string) => "0x" + digit.repeat(64);
const scope = { chainId: 6343, posts: "0x" + "1".repeat(40), communityId: id("2"),
  postId: id("3"), transactionHash: id("4"), viewerId: id("5") };
const song: PublicSongView = {
  manifest: { schema: "pirate.community-post/3", postId: scope.postId, authorId: id("6"),
    title: "Open water", language: "en", rating: "general" },
  transactionHash: scope.transactionHash, audioUrl: "/fixture.wav", postUrl: "/#song-" + scope.postId,
  practice: { chainId: scope.chainId, postsContract: scope.posts },
};
const first = { rank: 1, current: 0, handle: "crew.pirate" };
const board = { kind: "ready", rows: [first, { ...first, handle: "anchor.pirate" },
  { ...first, rank: 3, handle: "port.pirate" }],
  viewer: { ...first, best: 3, days: 4, week: Array(7).fill(false) } };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

async function mount() {
  const { communityId, postId } = scope;
  const canonicalOrigin = "https://community.invalid", authority = id("7");
  vi.stubGlobal("pirateEarlyReads", Object.assign(new Map(), {
    publicService: "https://service.invalid", expectedCommunityId: communityId, communityOrigin: canonicalOrigin,
    memberGeneration: 2,
  }));
  const guard: NonNullable<Window["pirateAddressGuard"]> = (send, url, init) => send(url, init);
  vi.stubGlobal("pirateAddressGuard", guard);
  const service = await import("../src/live/member-service.ts");
  const { memberSongBoard } = await import("../src/live/member-song-board.ts");
  const until = Date.now() + 60_000;
  sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({
    scope: JSON.stringify([location.origin, communityId, canonicalOrigin, 2, authority]), until,
  }));
  const token = "a".repeat(64);
  sessionStorage.setItem("pirate.named-member.token", token);
  expect(service.configureNamedMember({
    schema: "pirate.community-client-config/1", communityId, canonicalOrigin, apiBase: "/api",
    protocolVersions: [5], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
    memberAccess: { authority, generation: 2, origins: [location.origin] },
  }, () => import("../src/live/member-actions.ts"))).toBe(true);
  service.resumeNamedSession();
  const login = vi.fn<typeof fetch>(async () => Response.json({
    authenticated: true, communityId, authorId: scope.viewerId, generation: 2,
    expiresAt: until, expiresInMs: 60_000, publicResults: "unavailable", publisher: false,
  }));
  const session: CommunitySessionView = await (await service.memberFetch("/api/session", {}, login)).json();
  expect(login).toHaveBeenCalledExactlyOnceWith("https://service.invalid/api/named/session", expect.objectContaining({
    method: "POST", credentials: "omit", headers: { "content-type": "application/json", authorization: "Bearer " + token },
  }));
  expect(JSON.parse(String(login.mock.calls[0][1]?.body))).toEqual({ communityId, generation: 2 });
  expect(service.namedChatLease(session.csrf)).toBeDefined();

  // Let the named action load and dispatch before withdrawing a grant or answering the read.
  const reads: { signal: AbortSignal; answer(reply: Response): void }[] = [];
  const send = vi.fn<typeof fetch>((_url, init) =>
    new Promise<Response>(answer => reads.push({ signal: init!.signal!, answer })));
  vi.stubGlobal("fetch", send);
  const get = vi.spyOn(service, "memberFetch");
  async function read(n: number) {
    await vi.waitFor(() => expect(reads).toHaveLength(n));
    const request = reads[n - 1];
    expect(send).toHaveBeenNthCalledWith(n, "https://service.invalid/api/named/actions/posts/" + postId + "/leaderboard",
      expect.objectContaining({ method: "GET", credentials: "omit", mode: "cors", cache: "no-store",
        redirect: "error", referrerPolicy: "no-referrer", signal: request.signal }));
    expect([...new Headers(send.mock.calls[n - 1][1]?.headers)]).toEqual([["authorization", "Bearer " + token]]);
    expect(request.signal).toBe(get.mock.calls[n - 1][1]?.signal);
    expect(request.signal.aborted).toBe(false);
    return request;
  }
  const grant: SongBoardAdmission = { verified: true, scope, marker: session.csrf, sessionGeneration: 3,
    authority: service.namedGrant(), expiresAt: until };
  const [admission, admit] = createSignal<SongBoardAdmission>();
  const [generation, change] = createSignal(3);
  const host = document.body.appendChild(document.createElement("div"));
  history.replaceState(null, "", "#song-" + postId);
  const recheck = vi.fn();
  dispose = render(() => {
    const owner = memberSongBoard(admission)(() => ({
      fragment: location.hash, communityId, feed: { schema: "pirate.community-feed/1", communityId, posts: [song] },
      session, sessionGeneration: generation(), pending: false, unavailable: false,
    }), { depth: () => 0, setDepth: vi.fn(), signIn: vi.fn(), recheckSession: recheck });
    window.addEventListener("popstate", owner.syncLocation);
    onCleanup(() => window.removeEventListener("popstate", owner.syncLocation));
    return <owner.Surfaces>
      <Show when={owner.navigation.read(scope)}>
        <button onClick={() => owner.navigation.open({ scope, title: song.manifest.title, onBack: vi.fn() })}>Open</button>
      </Show>
    </owner.Surfaces>;
  }, host);
  flush();
  const open = () => host.querySelector("button");
  const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');
  return { grant, admit, get, reads, read, recheck, change, open, dialog, service };
}

test("only a live, independently matching admission reads the exact post once through Back", async () => {
  const page = await mount();
  page.admit({ ...page.grant, verified: false } as unknown as SongBoardAdmission);
  flush();
  const guard = window.pirateAddressGuard;
  delete window.pirateAddressGuard;
  page.admit({ ...page.grant });
  flush();
  window.pirateAddressGuard = guard;
  // The missing guard short-circuits before admission() is tracked. Reselect with no grant.
  page.admit(undefined);
  page.change(4);
  flush();
  const grant = { ...page.grant, sessionGeneration: 4 };
  for (const patch of [
    { authority: "" }, { marker: "other" }, { sessionGeneration: 2 }, { expiresAt: Date.now() - 1 },
    ...Object.keys(scope).map(key => ({ scope: { ...scope, [key]: id("9") } })),
  ]) {
    page.admit({ ...grant, ...patch });
    flush();
  }
  expect(page.get).not.toHaveBeenCalled();
  page.admit(grant);
  flush();
  await page.read(1);
  expect(page.get).toHaveBeenCalledWith("/api/posts/" + scope.postId + "/leaderboard",
    { signal: page.reads[0].signal });
  page.reads[0].answer(Response.json(board));
  await vi.waitFor(() => expect(page.open()).toBeTruthy());
  const opener = page.open()!;
  opener.focus();
  opener.click();
  flush();
  const dialog = page.dialog()!;
  expect([...dialog.querySelectorAll("li")].map(row => row.value)).toEqual([1, 1, 3]);
  expect(dialog.querySelector('[aria-label="Your rank 1"]')).toBeTruthy();
  const back = dialog.querySelector("button")!;
  await vi.waitFor(() => expect(document.activeElement).toBe(back));
  for (const shiftKey of [false, true]) {
    const tab = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
    back.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(back);
  }
  back.click();
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  expect(page.dialog()).toBeNull();
  expect(page.get).toHaveBeenCalledOnce();
});

test("rotation, withdrawal and a lost tab suppress late bodies and a stale refusal", async () => {
  const page = await mount();
  page.admit(page.grant);
  flush();
  await page.read(1);
  let finish!: (value: unknown) => void;
  const pending = Response.json({});
  const body = vi.spyOn(pending, "json").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  page.reads[0].answer(pending);
  await vi.waitFor(() => expect(body).toHaveBeenCalledOnce());
  page.change(4);
  flush();
  page.admit({ ...page.grant, sessionGeneration: 4 });
  flush();
  await page.read(2);
  page.admit(undefined);
  flush();
  page.admit({ ...page.grant, sessionGeneration: 4 });
  flush();
  await page.read(3);
  page.service.forgetNamedSession();
  flush();
  expect(page.reads).toHaveLength(3);
  for (const read of page.reads) expect(read.signal.aborted).toBe(true);
  finish(board);
  page.reads[1].answer(new Response(null, { status: 401 }));
  page.reads[2].answer(Response.json(board));
  await new Promise(resolve => setTimeout(resolve, 0));
  flush();
  expect(page.open()).toBeNull();
  expect(page.recheck).not.toHaveBeenCalled();
});

test("malformed standings stay hidden and a current 401 rechecks without anonymous fallback", async () => {
  const page = await mount();
  let count = 0;
  for (const body of [
    { ...board, rows: [first, { ...first, handle: id("8") }] },
    { ...board, viewer: { ...board.viewer, week: [true] } },
    { ...board, rows: Array(9).fill(first) }, { ...board, rows: [{ ...first, rank: 2 }] },
    { ...board, rows: [{ ...first, current: -1 }] }, { ...board, account: id("7") },
  ]) {
    page.admit({ ...page.grant });
    flush();
    (await page.read(++count)).answer(Response.json(body));
    await new Promise(resolve => setTimeout(resolve, 0));
    flush();
    expect(page.open()).toBeNull();
  }
  page.admit(page.grant);
  flush();
  (await page.read(7)).answer(new Response(null, { status: 401 }));
  await vi.waitFor(() => expect(page.recheck).toHaveBeenCalledOnce());
  page.admit({ ...page.grant });
  flush();
  expect(page.get).toHaveBeenCalledTimes(7);
  expect(page.open()).toBeNull();
});
