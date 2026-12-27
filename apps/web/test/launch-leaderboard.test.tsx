import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { zeroHash } from "viem";
import type { PublicResult } from "../../../packages/records/results-v2.ts";
import { LeaderboardPage } from "../src/shell/leaderboard/leaderboard.tsx";
import { projectLeaderboard } from "../src/shell/leaderboard/projection.ts";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import { CommunityProfilePage } from "../src/shell/profiles/pages.tsx";
import { YourSongsPage } from "../src/shell/reference/your-songs-page.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

// Offline inputs at the public reader boundary. Period 12 opens Friday at 17 UTC.
const id = (n: number): `0x${string}` => `0x${String(n).padStart(40, "0")}`;
const scope = { chainId: 6343n, posts: id(21), communityId: id(22) };
const song = { ...scope, postId: id(23) };
const epoch = 1793552400n;
const friday = 1794589200n;
function take(member: number, day: number, post = song): PublicResult {
  const completedAt = epoch + BigInt(day) * 86400n;
  return {
    result: {
      sessionId: id(member * 100 + day), learner: id(member), enrollmentId: id(31),
      song: post, contentRevision: id(32), exercisesHash: id(33), linesTotal: 1,
      activity: 1, grader: id(34), scoringPolicy: id(35), qualificationPolicy: id(36),
      startedAt: completedAt - 30n, completedAt, status: 1, revision: 1, supersedes: id(0),
    },
    verified: true, commitment: id(37), period: BigInt(day), problems: [],
    lines: [{ ordinal: 1, status: "assessed", scoreBps: 9000 }], scoreBps: 9000,
  };
}
const longHandle = "tidewater-and-the-night-shift-singers.pirate";
const source = {
  scope, launchAt: epoch + 86400n, evaluatedAt: friday, complete: true,
  policies: new Map([[id(36), {
    activity: 1, graders: [id(34)], scoringPolicies: [id(35)], terminalStatuses: [1],
    minScoreBps: 7000, maxUnmeasuredBps: 1000,
  }]]),
  handles: new Map<string, string | null>([
    [id(1), longHandle], [id(2), "lowtide.pirate"], [id(3), "gull.pirate"], [id(4), "north.pier"], [id(5), null],
  ]),
  viewer: id(4),
  results: [
    take(1, 11), take(1, 12), take(1, 12), take(2, 11), take(2, 12),
    take(3, 1), take(3, 2), take(3, 3), take(3, 11), take(3, 12),
    take(4, 0), take(4, 8), take(4, 11), take(4, 12, { ...song, postId: id(24) }),
    take(5, 10), take(5, 11), take(5, 12),
    take(4, 10, { ...song, communityId: id(25) }),
    take(4, 10, { ...song, posts: id(26) }), take(4, 10, { ...song, chainId: 1n }),
    take(4, 13),
  ],
};

test("one launch day across songs, best breaks ties, equal pairs leave gaps and no private IDs escape", () => {
  const board = projectLeaderboard(source);
  expect(JSON.stringify(board)).not.toContain("0x");
  expect(board).toMatchObject({
    kind: "ready",
    rows: [
      { rank: 1, handle: "gull.pirate", current: 2 },
      { rank: 2, handle: longHandle, current: 2 },
      { rank: 2, handle: "lowtide.pirate", current: 2 },
      { rank: 2, handle: "north.pier", current: 2 },
    ],
    viewer: { rank: 2, current: 2, best: 2, days: 3, week: [true, false, false, true, true, false, false] },
  });
  const single = projectLeaderboard({ ...source, scope: song });
  expect(single).toMatchObject({
    rows: [{ rank: 1 }, { rank: 2 }, { rank: 2 }, { rank: 4 }],
    viewer: { rank: 4, current: 1, best: 1, days: 2, week: [true, false, false, true, false, false, false] },
  });
  const before = projectLeaderboard({ ...source, evaluatedAt: friday - 1n });
  expect(before).toMatchObject({ viewer: { days: 2, current: 1 } });
});

function invalidated(day: number): PublicResult {
  const prior = take(4, day);
  return {
    ...prior, verified: false, commitment: id(38),
    result: { ...prior.result, status: 5, revision: 2, supersedes: prior.commitment },
  };
}

test("a verified pre-policy result leaves later qualifying days visible without earning a day", () => {
  const early = take(4, 10);
  early.result.qualificationPolicy = zeroHash;
  expect(projectLeaderboard({ ...source, results: [early, take(4, 11), take(3, 12)] })).toMatchObject({
    kind: "ready",
    rows: [
      { rank: 1, handle: "gull.pirate", current: 1 },
      { rank: 1, handle: "north.pier", current: 1 },
    ],
    viewer: { best: 1, days: 1, week: [false, false, false, true, false, false, false] },
  });
});

test("a canonical invalidation removes only its session, preserving another same-day pass and other learners", () => {
  const retry = take(4, 12);
  retry.result.sessionId = id(99);
  const results = [invalidated(11), invalidated(12), retry, take(3, 11), take(3, 12)];
  expect(projectLeaderboard({ ...source, results })).toMatchObject({
    kind: "ready",
    rows: [
      { rank: 1, handle: "gull.pirate", current: 2 },
      { rank: 2, handle: "north.pier", current: 1 },
    ],
    viewer: { best: 1, days: 1, week: [false, false, false, false, true, false, false] },
  });
});

test("unresolved policy, period or revision evidence still blocks a mixed board", () => {
  const early = take(4, 10);
  early.result.qualificationPolicy = zeroHash;
  const unknown = take(4, 11);
  unknown.result.qualificationPolicy = id(39);
  for (const evidence of [
    unknown, { ...early, verified: false }, { ...early, period: 9n },
    { ...invalidated(11), problems: ["revision_mismatch"] },
    { ...invalidated(11), period: 10n },
  ]) {
    expect(projectLeaderboard({ ...source, results: [evidence, take(3, 12)] }).kind).toBe("unavailable");
  }
});

test("missing coverage, unverified evidence, missing policy and unsafe attribution cannot give a zero", () => {
  for (const change of [
    { complete: false }, { policies: new Map() }, { handles: new Map() },
    { results: [{ ...take(4, 11), verified: false }] },
    { handles: new Map([[id(4), id(4)]]), results: [take(4, 11)] },
  ]) expect(projectLeaderboard({ ...source, ...change }).kind).toBe("unavailable");
});

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);

test("the board shows the full public handle and the viewer outside the first eight places", () => {
  const handles = new Map(source.handles);
  const results = [...source.results];
  for (let n = 6; n <= 10; n++) {
    handles.set(id(n), `crew-${n}.pirate`);
    results.push(take(n, 10), take(n, 11), take(n, 12));
  }
  const board = projectLeaderboard({ ...source, scope: song, handles, results });
  const back = vi.fn();
  dispose = render(() => <LeaderboardPage title="Low tide" board={board} onBack={back} />, document.body);
  flush();
  const rows = document.querySelectorAll("ol > li");
  expect(rows).toHaveLength(8);
  expect(rows[5].textContent).toContain("gull.pirate");
  expect(rows[6].querySelector("bdi")?.title).toBe(longHandle);
  expect(document.body.textContent).not.toContain("north.pier");
  expect(document.body.textContent).toContain("You");
  expect(document.body.textContent).toContain("2 days");
  expect(document.querySelector('[aria-label="Thursday: earned"]')).toBeTruthy();
  expect(document.querySelector('[aria-label="Friday: not earned"]')).toBeTruthy();
  expect(document.querySelector('[aria-label="Your rank 9"]')).toBeTruthy();
  document.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click();
  expect(back).toHaveBeenCalledOnce();
});

test("signing out clears your card, a failed read retries, only a complete empty read says no streaks", () => {
  const retry = vi.fn(), signIn = vi.fn();
  const [board, setBoard] = createSignal(projectLeaderboard(source));
  dispose = render(() => <LeaderboardPage title="Harbor" board={board()} onBack={() => {}}
    onRetry={retry} onSignIn={signIn} />, document.body);
  flush();
  expect(document.body.textContent).toContain("Best streak");
  setBoard(projectLeaderboard({ ...source, viewer: null }));
  flush();
  expect(document.body.textContent).not.toContain("Best streak");
  button("Sign in")!.click();
  expect(signIn).toHaveBeenCalledOnce();
  setBoard(projectLeaderboard({ ...source, complete: false }));
  flush();
  expect(document.body.textContent).not.toMatch(/No streaks|day streak|gull.pirate/);
  button("Try again")!.click();
  expect(retry).toHaveBeenCalledOnce();
  setBoard(projectLeaderboard({ ...source, results: [] }));
  flush();
  expect(document.body.textContent).toContain("No streaks yet");
  expect(document.body.textContent).not.toContain("your rank");
});

test("Your songs opens only the selected board on demand without assuming a streak", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true, addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const open = vi.fn(), navigate = vi.fn();
  dispose = render(() => <YourSongsPage songs={[]} state="not-yet-available"
    trending={[{ id: "post-2", title: "Low tide", songPath: "/#song-post-2", studyPath: "/study" }]}
    onLeaderboard={open} navigate={navigate} />, document.body);
  flush();
  document.querySelector<HTMLButtonElement>("ul button")!.click();
  await vi.waitFor(() => expect(button("Leaderboard")).toBeTruthy());
  expect(open).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Song streak");
  button("Leaderboard")!.click();
  expect(open).toHaveBeenCalledWith("post-2");
  expect(navigate).not.toHaveBeenCalled();
});

test.each(["song", "leaderboard"])("a song without activities or a streak still opens its %s", async (action) => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true, addEventListener() {}, removeEventListener() {},
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const open = vi.fn(), navigate = vi.fn();
  const songPath = "/#song-post-3";
  dispose = render(() => <YourSongsPage songs={[]} state="not-yet-available"
    trending={[{ id: "post-3", title: "High tide", songPath }]}
    onLeaderboard={open} navigate={navigate} />, document.body);
  flush();
  document.querySelector<HTMLButtonElement>("ul button")!.click();
  await vi.waitFor(() => expect(button("Leaderboard")).toBeTruthy());
  expect(navigate).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  if (action === "song") {
    const link = document.querySelector<HTMLAnchorElement>(`a[href="${songPath}"]`);
    expect(link?.textContent?.trim()).toBe("Open song");
    link!.click();
    expect(navigate).toHaveBeenCalledWith(songPath);
    expect(open).not.toHaveBeenCalled();
  } else {
    button("Leaderboard")!.click();
    expect(open).toHaveBeenCalledWith("post-3");
    expect(navigate).not.toHaveBeenCalled();
  }
});

test("the profile entry opens on demand only on your own profile", async () => {
  const open = vi.fn();
  const [author, setAuthor] = createSignal<string>();
  const profile = {
    schema: "pirate.community-profile/1" as const, communityId: "harbor",
    authorId: "member", revision: 1, displayName: "harbor.pirate",
    bio: null, avatarRef: null, coverRef: null,
  };
  dispose = render(() => {
    const integration = createCommunityProfileIntegration({
      communityId: () => "harbor", ready: () => true,
      identity: () => ({ authorId: "member", scopeKey: "fixture", csrf: "fixture" }),
      client: () => ({
        owner: async () => ({
          schema: "pirate.community-profile-owner/1", communityId: "harbor",
          accountId: "fixture", profile, capabilities: { metadata: true, publicMedia: false, handles: false },
        }),
        public: async (authorId) => ({ ...profile, authorId, displayName: "other.pirate" }),
        activity: async (authorId) => ({
          schema: "pirate.community-profile-activity/1", communityId: "harbor",
          authorId, profile: { ...profile, authorId }, items: [], nextCursor: null,
          window: "current-public-catalogue",
        }),
        authors: async () => [], receipt: async () => null,
        save: async () => { throw new Error("read only"); },
      }),
    });
    return <CommunityProfilePage integration={integration} navigate={() => {}}
      signIn={async () => {}} logout={async () => {}} canSignIn
      communityId="harbor" authorityKey="fixture" authorId={author()} onLeaderboard={open} />;
  }, document.body);
  await vi.waitFor(() => expect(button("Leaderboard")).toBeTruthy());
  expect(open).not.toHaveBeenCalled();
  button("Leaderboard")!.click();
  expect(open).toHaveBeenCalledOnce();
  setAuthor("other");
  await vi.waitFor(() => expect(document.querySelector("h1")?.textContent).toBe("other.pirate"));
  expect(button("Leaderboard")).toBeUndefined();
});
