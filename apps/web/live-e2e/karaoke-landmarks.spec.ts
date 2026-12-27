// Actual built App -> LearningPageMount -> KaraokePage. Reuses the
// account harness's explicit session/SDK simulation; adds only narrow GETs.
// No take, signature, provider connection, recording or scoring is fabricated.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { serveCapabilities } from "./capabilities-fixture.ts";
import {
  accounts,
  expectAccount,
  origin,
  serveAccounts,
} from "./account-fixture.ts";
import { expectInsideLearningActivityColumn, expectLearningActivityFrame, learningActivityMetrics } from "../test/activity-frame-playwright.ts";

const unavailable = { name: "Couldn’t load Karaoke", level: 1, exact: true } as const;
const overlay = (page: Page) => page.locator(".live-karaoke-overlay");

async function failureMain(page: Page) {
  const activity = overlay(page);
  await expect(activity).toBeVisible();
  await expect(activity.getByRole("main")).toHaveCount(1);
  const main = activity.getByRole("main", { name: "Karaoke: Fixture song", exact: true });
  await expect(main).toBeVisible();
  await expectLearningActivityFrame(main);
  await expect(main.getByRole("heading", unavailable)).toBeVisible();
  await expect(main.getByRole("alert")).toHaveText("Couldn’t load Karaoke");
  await expect(
    main.getByText(/scorable lyrics|could not complete|That didn’t work/),
  ).toHaveCount(0);

  // Inspect semantic ancestors of this failure main, not a document-wide main
  // count: an inactive background shell is not this route's page landmark.
  const failure = page.getByRole("main").filter({
    has: page.getByRole("heading", unavailable),
  });
  for (const role of [
    "banner", "complementary", "contentinfo", "form",
    "main", "navigation", "region", "search",
  ] as const) {
    await expect(page.getByRole(role).filter({ has: failure })).toHaveCount(0);
  }
  await expect(main.getByRole("button", { name: "Try again", exact: true })).toBeEnabled();
  await expect(main.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  return main;
}

async function retryByKeyboard(page: Page, main: Locator) {
  const retry = main.getByRole("button", { name: "Try again", exact: true });
  await retry.focus();
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
}

async function expectClosed(page: Page) {
  await expect(overlay(page)).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has("sing")).toBe(false);
  await expect(page.locator("#app-content")).toBeFocused();
  // The 2026-11-21 owner ruling removed the site footer's document links;
  // the application chrome is the proof the normal app is back.
  await expect(page.locator("[data-application-chrome]")).toBeVisible();
  await expect(page.locator(".live-karaoke audio")).toHaveCount(0);
}

// A one-second silent PCM asset lets the real audio element preload normally.
// It is a test-only backing asset, never a scored/provider stream or recording.
function silentBacking() {
  const samples = 8000;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 1000 },
]) {
  for (const mode of ["empty", "error"] as const) {
    test(`actual App Karaoke ${mode} has an unnested main and keyboard recovery at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const pageErrors: string[] = [];
      const writes: string[] = [];
      const unexpectedKaraoke: string[] = [];
      let walletReads = 0;
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const state = await serveAccounts(page);
      // Existing fixture owns this modeled cookie and genuine random private
      // account ID. This test never asks its simulated wallet to sign/connect.
      state.signedInAs("first");
      const postId = state.firstLesson.song.postId;
      const songPath = `/api/public/posts/${postId}/karaoke`;
      const instrumentalPath = `/api/karaoke/posts/${postId}/instrumental`;
      const songReads: string[] = [];
      const attemptReads: string[] = [];
      let ready = false;
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.origin !== origin) return;
        if (url.pathname === "/__fixture/wallet") walletReads++;
        if (url.pathname.startsWith("/api/") && request.method() !== "GET") {
          writes.push(`${request.method()} ${url.pathname}`);
        }
        if (
          url.pathname.startsWith("/api/karaoke/") &&
          !["/api/karaoke/attempt", instrumentalPath].includes(url.pathname)
        ) unexpectedKaraoke.push(url.pathname);
      });

      // These are the real source port's endpoints. All other routes retain
      // serveAccounts, including its actual current-session/account checks.
      await page.route(`${origin}${songPath}`, async (route) => {
        const request = route.request();
        expect(request.method()).toBe("GET");
        expect(request.headers()["x-study-account"]).toBe(accounts.first);
        expect(new URL(request.url()).search).toBe("");
        songReads.push(new URL(request.url()).pathname);
        if (!ready && mode === "error") {
          return route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "fixture_song_unavailable" }),
          });
        }
        return route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            lines: ready ? [{
              lineId: `0x${"4".repeat(64)}`,
              ordinal: 0,
              text: "Fixture timing",
              startMs: 0,
              endMs: 800,
              words: [
                { text: "Fixture", startMs: 0, endMs: 400 },
                { text: "timing", startMs: 400, endMs: 800 },
              ],
            }] : [],
            segments: [],
          }),
        });
      });
      await page.route(
        (url) => url.origin === origin && url.pathname === "/api/karaoke/attempt",
        async (route) => {
          const request = route.request();
          expect(request.method()).toBe("GET");
          expect(request.headers()["x-study-account"]).toBe(accounts.first);
          expect(new URL(request.url()).search).toBe(`?postId=${postId}`);
          attemptReads.push(request.url());
          // Explicit canonical empty read, never a ticket/result/proof stub.
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ state: "none" }),
          });
        },
      );
      const backing = silentBacking();
      await page.route(`${origin}${instrumentalPath}`, async (route) => {
        expect(route.request().method()).toBe("GET");
        await route.fulfill({ contentType: "audio/wav", body: backing });
      });

      const url = new URL(state.url);
      url.searchParams.delete("study");
      url.searchParams.set("sing", postId);
      await page.goto(url.href);
      let main = await failureMain(page);
      expect(songReads).toEqual([songPath]);
      // The song's readiness comes first; /api/karaoke/attempt waits for a ready song.
      expect(attemptReads).toEqual([]);
      await expectAccount(page, accounts.first, state.privateIds.first);

      await retryByKeyboard(page, main);
      await expect.poll(() => songReads.length).toBe(2);
      main = await failureMain(page);
      expect(songReads).toEqual([songPath, songPath]);
      expect(attemptReads).toEqual([]);

      // Real failure control invokes App.closeStudy and disposes the source
      // page/port; no fake onExit or alternate App entry is injected.
      const back = main.getByRole("button", { name: "Back", exact: true });
      await back.focus();
      await expect(back).toBeFocused();
      await page.keyboard.press("Enter");
      await expectClosed(page);

      // Reenter through actual community/song controls, preserving the owner
      // and original post. A still-failing route remains explicitly retryable.
      await page.getByRole("main", { name: "Community feed", exact: true })
        .getByRole("link", { name: "Fixture song", exact: true }).click();
      await expect(
        page.getByRole("navigation", { name: "Song activities", exact: true }),
      ).toBeVisible();
      await page.getByRole("navigation", { name: "Song activities" })
        .getByRole("link", { name: "Karaoke", exact: true }).click();
      main = await failureMain(page);
      expect(songReads).toEqual([songPath, songPath, songPath]);
      ready = true;
      await retryByKeyboard(page, main);
      await expect.poll(() => songReads.length).toBe(4);
      await expect(overlay(page).getByRole("heading", unavailable)).toHaveCount(0);
      // The practice surface is the route's main landmark since the
      // 2026-11-21 design-lock slice; it was a bare region before.
      const practice = overlay(page).getByRole("main", { name: "Fixture song", exact: true });
      await expect(practice).toBeVisible();
      await expect(practice.getByRole("heading", { name: "Fixture song", level: 1, exact: true })).toHaveCount(1);
      const lyric = practice.getByRole("paragraph").filter({ hasText: "Fixture timing" });
      await expect(lyric).toBeVisible();
      await expectLearningActivityFrame(practice);
      await expectInsideLearningActivityColumn(practice, lyric);
      const startAction = practice.getByRole("button", { name: "Start", exact: true });
      await expectInsideLearningActivityColumn(practice, startAction);
      await expect(lyric).toMatchAriaSnapshot("- paragraph: Fixture timing");
      await expect(startAction).toBeEnabled();
      expect(attemptReads).toEqual([`${origin}/api/karaoke/attempt?postId=${postId}`]);
      expect(new URL(page.url()).searchParams.get("sing")).toBe(postId);
      await expectAccount(page, accounts.first, state.privateIds.first);

      const exit = practice.getByRole("button", { name: "Exit karaoke", exact: true });
      await expect(exit).toHaveAttribute("data-exit-icon", "close");
      const ltrExitBox = (await exit.boundingBox())!;
      await page.evaluate(() => { document.documentElement.dir = "rtl"; });
      await expectLearningActivityFrame(practice);
      const rtlExitBox = (await exit.boundingBox())!;
      expect(rtlExitBox.x).toBeGreaterThan(ltrExitBox.x);
      await page.evaluate(() => { document.documentElement.dir = "ltr"; });

      await page.setViewportSize({ width: viewport.width, height: 420 });
      const beforeScroll = await learningActivityMetrics(practice);
      const scroller = practice.locator('[data-activity-frame-slot="content"]');
      await scroller.focus();
      await page.keyboard.press("End");
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      const afterScroll = await learningActivityMetrics(practice);
      expect(afterScroll.header?.top).toBe(beforeScroll.header?.top);
      expect(afterScroll.footer?.top).toBe(beforeScroll.footer?.top);
      expect(await page.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(0);
      const lyricVisible = await practice.evaluate((root) => {
        const content = root.querySelector('[data-activity-frame-slot="content"]');
        const line = root.querySelector(".karaoke-line");
        if (!content || !line) return false;
        const contentRect = content.getBoundingClientRect();
        const lineRect = line.getBoundingClientRect();
        return lineRect.bottom > contentRect.top && lineRect.top < contentRect.bottom;
      });
      expect(lyricVisible).toBe(true);
      await page.setViewportSize(viewport);

      await exit.focus();
      await page.keyboard.press("Enter");
      await expectClosed(page);
      expect(songReads).toEqual([songPath, songPath, songPath, songPath]);
      expect(writes).toEqual([]);
      expect(unexpectedKaraoke).toEqual([]);
      expect(walletReads).toBe(0);
      expect(state.counts).toEqual({ starts: 0, abandons: 0, refusedAccount: 0, foreign: 0 });
      expect(state.lessonsOf("first")).toEqual([state.firstLesson]);
      expect(state.lessonsOf("second")).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  }
}

for (const phase of ["open", "closed"]) test("Quicknet song shows automatic entry and keeps Karaoke available (" + phase + ")", async ({ page }) => {
  if (phase === "closed") await page.setViewportSize({ width: 390, height: 844 });
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const { postId } = state.firstLesson.song;
  const now = Date.now();
  await page.clock.install({ time: now });
  const writes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/__fixture/wallet" || (path.startsWith("/api/") && request.method() !== "GET"))
      writes.push(path);
  });
  await serveCapabilities(page, origin, {
    schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false,
    upload: false, publication: false, learningServiceMode: "internal", membership: false,
    study: true, rewards: true, policyVersion: "fixture",
  });
  const offer = {
    offerId: "group_song", postId, drawingId: "34933571", ticketCount: 0,
    mode: "quicknet-6343", opensAt: now - 60000, cutoffAt: now + 60000,
    chance: { numerator: "5", denominator: "10" },
  };
  await page.route(origin + "/api/rewards/offers", (route) => route.fulfill({ json: {
    practiceOnly: true, offers: [offer, { ...offer, offerId: "other", postId: null }],
  } }));
  await page.route(origin + "/api/public/posts/" + postId + "/karaoke", (route) =>
    route.fulfill({ json: { lines: [{
      lineId: "0x" + "4".repeat(64), ordinal: 0, text: "Fixture timing", startMs: 0, endMs: 800,
      words: [{ text: "Fixture", startMs: 0, endMs: 400 }, { text: "timing", startMs: 400, endMs: 800 }],
    }], segments: [] } }));
  await page.route(
    (url) => url.origin === origin && url.pathname === "/api/karaoke/attempt",
    (route) => {
      expect(new URL(route.request().url()).searchParams.get("postId")).toBe(postId);
      return route.fulfill({ json: { state: "none" } });
    },
  );
  await page.route(origin + "/api/karaoke/posts/" + postId + "/instrumental", (route) =>
    route.fulfill({ contentType: "audio/wav", body: silentBacking() }));
  await page.goto(origin + "/#song-" + postId);
  // The links are for everyone. The gift lists every activity but counts only what earns, and
  // the draw terms open from the Lottery pill.
  const rewards = page.getByRole("article")
    .getByRole("group", { name: "Post actions" })
    .getByRole("button", { name: "Rewards, 1 activity", exact: true });
  await expect(rewards).toHaveText("1");
  const links = page.getByRole("article").getByRole("navigation", { name: "Song activities" });
  await expect(links.getByRole("link")).toHaveCount(2);
  await expect(links.getByRole("link", { name: "Study", exact: true })).toHaveAttribute("href", "/?study=" + postId);
  const activities = page.getByRole("dialog").getByRole("navigation", { name: "Song activities" });
  const draw = page.getByRole("region", { name: "Karaoke draw" });
  await expect(activities).toHaveCount(0);
  await expect(draw).toHaveCount(0);
  await expect(page.getByRole("article").getByRole("link", { name: "Wallet", exact: true })).toHaveCount(0);
  await rewards.click();
  const sheet = page.getByRole("dialog", { name: "Rewards" });
  await expect(sheet).toBeVisible();
  await expect(activities.getByRole("link")).toHaveCount(2);
  await expect(activities.getByRole("link", { name: "Study" })).toHaveAttribute("href", "/?study=" + postId);
  const pill = activities.getByRole("button", { name: "Lottery terms", exact: true });
  await expect(activities.getByRole("button")).toHaveCount(1);
  await expect(pill).toHaveText("Lottery");
  await expect(draw).toHaveCount(0);
  await expect(sheet.getByRole("link", { name: "Wallet" })).toHaveCount(0);
  await pill.click();
  const terms = page.getByRole("dialog", { name: "Karaoke draw" });
  await expect(terms).toBeVisible();
  await expect(activities).toHaveCount(0);
  await expect(page.locator(":focus")).toHaveCount(1);
  await expect(draw).toHaveCount(1);
  await expect(draw).toContainText("One shared chance per song per draw");
  await expect(draw).toContainText("Finish a recorded Karaoke performance while entry is open.");
  await expect(draw).toContainText("At least one line must be assessed. Any score counts.");
  await expect(draw).toContainText("qualifying public Karaoke result");
  await expect(draw).toContainText("automatically");
  await expect(draw).toContainText("first 500 accounts");
  await expect(draw).toContainText("The song’s chance to win is 1 in 2.");
  await expect(draw).toContainText("equal shares");
  await expect(draw).toContainText("only to claim");
  await expect(draw).toContainText("no cash value");
  await expect(draw).not.toContainText(/Megapot|ticket|prize|deadline|30 days|[0-9]:[0-9]/i);
  await expect(draw.getByRole("button")).toHaveCount(0);
  const sing = activities.getByRole("link", { name: "Karaoke", exact: true });
  if (phase === "closed") {
    await page.clock.fastForward(61000);
    await expect(draw).toContainText("Entry closed");
    await expect(draw).not.toContainText("automatically");
    await expect(draw).not.toContainText("Finish a recorded Karaoke performance");
  }
  await terms.getByRole("button", { name: "Back to rewards", exact: true }).click();
  await expect(draw).toHaveCount(0);
  if (phase === "closed") {
    await expect(sheet).toBeVisible();
    await expect(pill).toHaveCount(0);
    await expect(activities.getByRole("link")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Rewards, 0 activities" })).toBeVisible();
    await expect(rewards).toHaveCount(0);
    await links.getByRole("link", { name: "Karaoke", exact: true }).click();
  } else {
    await expect(sheet).toBeVisible();
    await expect(sing).toHaveAttribute("href", "/?sing=" + postId);
    await sing.click();
  }
  await expect(overlay(page).getByRole("button", { name: "Start", exact: true })).toBeEnabled();
  expect(new URL(page.url()).searchParams.get("sing")).toBe(postId);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  expect(writes).toEqual([]);
  if (phase === "closed") {
    // A returning learner no longer receives the closed offer.
    await page.route(origin + "/api/rewards/offers", (route) =>
      route.fulfill({ json: { practiceOnly: true, offers: [] } }));
    const accountId = "11111111-1111-4111-8111-111111111111";
    await page.route(origin + "/api/rewards/wallet", (route) => route.fulfill({ json: {
      schema: "pirate.learner-wallet/1", accountId, address: accounts.first,
      chainId: 6343, token: "0x" + "11".repeat(20), decimals: 6, balanceAtomic: "0",
      operator: false, practiceOnly: true, drawings: [],
    } }));
    await page.route((url) => url.origin === origin && url.pathname === "/api/rewards/credits",
      (route) => route.fulfill({ json: { object: "reward_credit_list", accountId, items: [], next_cursor: null } }));
    const offersRead = page.waitForResponse(origin + "/api/rewards/offers");
    await page.goto(origin + "/#song-" + postId);
    await offersRead;
    // Without an open draw nothing earns.
    await expect(links.getByRole("link", { name: "Karaoke", exact: true })).toBeVisible();
    await expect(rewards).toHaveCount(0);
    await expect(draw).toHaveCount(0);
    await page.goto(origin + "/wallet");
    await expect(page.getByRole("button", { name: "Refresh balances" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(writes).toEqual([]);

    // A visitor has no offers to read, so the song keeps its plain links.
    state.signedInAs(null);
    await page.goto(origin + "/#song-" + postId);
    await page.reload();
    await expect(links.getByRole("link")).toHaveCount(2);
    await expect(links.getByRole("link", { name: "Study", exact: true })).toHaveAttribute("href", "/?study=" + postId);
    await expect(links.getByRole("link", { name: "Karaoke", exact: true })).toHaveAttribute("href", "/?sing=" + postId);
    await expect(rewards).toHaveCount(0);
    await expect(draw).toHaveCount(0);
  }
});

for (const outcome of ["member", "visitor", "session 503", "session unreachable"] as const) test("a song shows its links before the session answers, and the gift moves none of them (" + outcome + ")", async ({ page }) => {
  const member = outcome === "member";
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await serveAccounts(page);
  state.signedInAs(outcome === "visitor" ? null : "first");
  await serveCapabilities(page, origin, {
    schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false,
    upload: false, publication: false, learningServiceMode: "internal", membership: false,
    study: true, rewards: true, policyVersion: "fixture",
  });
  await page.route(origin + "/api/rewards/offers", (route) =>
    route.fulfill({ json: { practiceOnly: true, offers: [{
      offerId: "group_song", postId: state.firstLesson.song.postId, drawingId: "34933571", ticketCount: 0,
      mode: "quicknet-6343", opensAt: Date.now() - 60_000, cutoffAt: Date.now() + 600_000,
    }] } }));
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(origin + "/api/session", async (route) => {
    await held;
    if (outcome === "session unreachable") return route.abort("failed");
    if (outcome === "session 503") return route.fulfill({ status: 503, json: { error: "session_unavailable" } });
    await route.fallback();
  }, { times: 1 });
  try {
    await page.goto(origin + "/#song-" + state.firstLesson.song.postId);
    const rewards = page.getByRole("button", { name: "Rewards, 1 activity", exact: true });
    const study = page.getByRole("navigation", { name: "Song activities" })
      .getByRole("link", { name: "Study", exact: true });
    await expect(study).toBeVisible();
    await expect(rewards).toHaveCount(0);
    const before = (await study.boundingBox())!;
    // A link that is built again loses its focus, and a tap on it is lost.
    await study.focus();
    const settled = outcome === "session unreachable"
      ? page.waitForEvent("requestfailed", (request) => request.url() === origin + "/api/session")
      : page.waitForResponse(origin + "/api/session");
    release();
    await settled;
    if (member) await expect(rewards).toBeVisible();
    else await expect(rewards).toHaveCount(0);
    // The authors' profiles are read again for the session and renew the song.
    if (member) await expect(page.getByRole("link", { name: "Fixture first account" })).toBeVisible();
    await expect(study).toBeFocused();
    expect(await study.boundingBox()).toEqual(before);
  } finally {
    release();
  }
});

test("an unanswered session read holds back no link, and a tap asks again", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const { postId } = state.firstLesson.song;
  await page.clock.install();
  await serveCapabilities(page, origin, {
    schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false,
    upload: false, publication: false, learningServiceMode: "internal", membership: false,
    study: true, rewards: true, policyVersion: "fixture",
  });
  await page.route(origin + "/api/rewards/offers", (route) =>
    route.fulfill({ json: { practiceOnly: true, offers: [] } }));
  let sessionReads = 0;
  const signOrLeave: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/session") sessionReads++;
    if (path.startsWith("/api/auth/")) signOrLeave.push(path);
  });
  // The server accepts the first read and never answers it.
  await page.route(origin + "/api/session", () => undefined, { times: 1 });
  await page.goto(origin + "/#song-" + postId);
  const rewards = page.getByRole("button", { name: "Rewards, 0 activities" });
  const study = page.getByRole("navigation", { name: "Song activities" })
    .getByRole("link", { name: "Study", exact: true });
  await expect(study).toBeVisible();

  // Nothing asks again or swaps the row back by itself.
  await page.clock.fastForward(60000);
  await expect(study).toBeVisible();
  await expect(rewards).toHaveText("0");
  expect(sessionReads).toBe(1);

  // The member was never signed out: one tap reads the same session and opens.
  await study.click();
  await expect(page.locator(".live-study-overlay")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("study")).toBe(postId);
  expect(sessionReads).toBeGreaterThan(1);
  expect(signOrLeave).toEqual([]);
});

test("an open tab reads new draws when a song is opened, at most once a minute", async ({ page }) => {
  const state = await serveAccounts(page);
  state.signedInAs("first");
  const { postId } = state.firstLesson.song;
  await page.clock.install();
  await serveCapabilities(page, origin, {
    schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false,
    upload: false, publication: false, learningServiceMode: "internal", membership: false,
    study: true, rewards: true, policyVersion: "fixture",
  });
  let reads = 0;
  let answer: "none" | "draw" | "fault" = "none";
  await page.route(origin + "/api/rewards/offers", (route) => {
    reads++;
    if (answer === "fault") return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fulfill({ json: { practiceOnly: true, offers: answer === "none" ? [] : [{
      offerId: "group_song", postId, drawingId: "34933571", ticketCount: 0,
      mode: "quicknet-6343", opensAt: Date.now() - 60_000, cutoffAt: Date.now() + 3_600_000,
    }] } });
  });
  const songs = page.getByRole("heading", { name: "Your songs", level: 1 });
  const study = page.getByRole("navigation", { name: "Song activities" })
    .getByRole("link", { name: "Study", exact: true });
  const rewards = page.getByRole("button", { name: "Rewards, 1 activity", exact: true });
  const openSong = async () => {
    await page.goto(origin + "/#/songs");
    await expect(songs).toBeVisible();
    await page.goto(origin + "/#song-" + postId);
    await expect(study).toBeVisible();
  };
  await page.goto(origin + "/#/songs");
  await expect(songs).toBeVisible();
  await expect.poll(() => reads).toBeGreaterThan(0);
  const atStart = reads;

  // Within the minute, opening a song asks nothing.
  answer = "draw";
  await openSong();
  await expect(rewards).toHaveCount(0);
  expect(reads).toBe(atStart);

  // Time alone asks nothing either. The next song opened shows the new draw.
  await page.goto(origin + "/#/songs");
  await page.clock.fastForward(61_000);
  await expect(songs).toBeVisible();
  expect(reads).toBe(atStart);
  await openSong();
  await expect(rewards).toBeVisible();
  expect(reads).toBe(atStart + 1);
  await openSong();
  expect(reads).toBe(atStart + 1);

  // A read that fails takes no draw away.
  answer = "fault";
  await page.clock.fastForward(61_000);
  const failed = page.waitForResponse(origin + "/api/rewards/offers");
  await openSong();
  await failed;
  await expect(rewards).toBeVisible();
  expect(reads).toBe(atStart + 2);
});
