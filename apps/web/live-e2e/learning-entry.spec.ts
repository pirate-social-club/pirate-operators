import { expect, test, type Page } from "@playwright/test";
import { fixtureInstrumentalWav } from "../karaoke-e2e/fixture.ts";
import type { CommunityCapabilities } from "../src/api-contract.ts";
import { holdFullAnswer, serveCapabilities } from "./capabilities-fixture.ts";
import { readyStudy } from "./community-controls.ts";
import { origin, serveStudy } from "./study-fixture.ts";

const sessionUrl = origin + "/api/session";
const study = (page: Page) => page.locator(".live-study-overlay");
const karaoke = (page: Page) => page.locator(".live-karaoke-overlay");
const startKaraoke = (page: Page) =>
  karaoke(page).getByRole("button", { name: "Start", exact: true });
const activityLink = (page: Page, name: "Study" | "Karaoke") =>
  page.getByRole("navigation", { name: "Song activities" }).getByRole("link", { name, exact: true });

async function serveLearningEntry(
  page: Page,
  profile: "web2-private" | "web2-disabled" | "v3",
  anonymous = false,
  connectWallet?: () => Promise<"success" | "cancelled">,
) {
  const web2 = profile !== "v3";
  const fixture = await serveStudy(page, { anonymous, privateStudy: web2, connectWallet });
  const postId = new URL(fixture.url).searchParams.get("study")!;
  const capabilities: CommunityCapabilities = {
    schema: "pirate.community-capabilities/1",
    signIn: true,
    creatorConnection: false,
    upload: false,
    publication: false,
    study: true,
    policyVersion: "fixture",
    ...(web2 ? { membership: false, studyRuntime: "private-v5" } : {}),
    ...(profile !== "web2-disabled" ? { learningServiceMode: "internal" } : {}),
  };
  await serveCapabilities(page, origin, capabilities);
  let attemptReads = 0;
  await page.route(origin + "/api/karaoke/attempt?*", (route) => {
    expect(route.request().method()).toBe("GET");
    attemptReads++;
    return route.fulfill({ json: { state: "none" } });
  });
  await page.route(origin + "/api/public/posts/*/karaoke", (route) =>
    route.fulfill({
      json: {
        lines: [
          { lineId: "fixture-line", ordinal: 1, text: "Hold me close", startMs: 0, endMs: 1000, words: [] },
        ],
        segments: [],
      },
    }),
  );
  await page.route(origin + "/api/karaoke/posts/*/instrumental", (route) =>
    route.fulfill({ contentType: "audio/wav", body: fixtureInstrumentalWav(2000) }),
  );
  const takeRequests: string[] = [];
  await page.route(origin + "/api/karaoke/enrollment", (route) => {
    if (route.request().postDataJSON()?.activity === "study") return route.fallback();
    expect(route.request().method()).toBe("POST");
    takeRequests.push("enrollment");
    return web2
      ? route.fulfill({ status: 409, json: { error: "enrollment_unavailable" } })
      : route.fulfill({ json: { active: true } });
  });
  await page.route(origin + "/api/karaoke/tickets", (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ postId });
    takeRequests.push("tickets");
    // The live route reached the ticket service. Provider capture is covered separately.
    return route.fulfill({ status: 503, json: { error: "fixture_ticket_unavailable" } });
  });
  const signInRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(origin + "/api/auth/")) {
      signInRequests.push(new URL(request.url()).pathname);
    }
  });
  return { postId, capabilities, takeRequests, signInRequests, attemptReads: () => attemptReads, counts: fixture.counts };
}

async function openSong(page: Page) {
  await page.goto(origin);
  const homeUrl = page.url();
  await page.locator("[data-community-post]").getByRole("link", { name: "Fixture song", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture song", level: 1 })).toBeVisible();
  return homeUrl;
}

async function holdSession(page: Page, failure?: 401 | 403 | 503 | "transport") {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(sessionUrl, async (route) => {
    await held;
    if (failure === "transport") return route.abort("failed");
    if (failure === 401) return route.fulfill({ status: 401, json: { error: "session_required" } });
    if (failure) return route.fulfill({ status: failure, json: { error: "fixture_session_unavailable" } });
    await route.fallback();
  }, { times: 1 });
  return release;
}

async function failFirstChallenge(page: Page) {
  await page.route(origin + "/api/auth/challenge", (route) =>
    route.fulfill({ status: 503, json: { error: "fixture_challenge_unavailable" } }),
    { times: 1 },
  );
}

for (const profile of ["web2-private", "v3"] as const) {
  test(`${profile} Karaoke starts through the expected ticket and enrollment flow`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, profile);
    await openSong(page);
    await expect(activityLink(page, "Karaoke")).toBeVisible();
    await activityLink(page, "Karaoke").click();
    await expect(startKaraoke(page)).toBeEnabled();
    expect(new URL(page.url()).searchParams.get("sing")).toBe(fixture.postId);
    await startKaraoke(page).click();
    await expect.poll(() => fixture.takeRequests).toEqual(
      profile === "web2-private" ? ["tickets"] : ["enrollment", "tickets"],
    );
    if (profile === "web2-private") {
      const karaokeUrl = page.url();
      await page.reload();
      await expect(page).toHaveURL(karaokeUrl);
      await expect(startKaraoke(page)).toBeEnabled();
    }
  });
}

test("a song that Karaoke cannot be made for has no Karaoke, not even by link", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private");
  await serveCapabilities(page, origin, { ...fixture.capabilities, songsWithoutKaraoke: [fixture.postId] });
  await openSong(page);
  await expect(activityLink(page, "Study")).toBeVisible();
  await expect(activityLink(page, "Karaoke")).toHaveCount(0);
  await page.goto(`${origin}/?sing=${fixture.postId}`);
  await expect(page.getByRole("heading", { name: "Not available here" })).toBeVisible();
  await expect(karaoke(page)).toHaveCount(0);
  expect(fixture.attemptReads()).toBe(0);
});

test("Web2 without private Karaoke hides the song action and refuses a direct link", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-disabled");
  await openSong(page);
  await expect(activityLink(page, "Study")).toBeVisible();
  await expect(activityLink(page, "Karaoke")).toHaveCount(0);
  await page.goto(`${origin}/?sing=${fixture.postId}`);
  await expect(page.getByRole("heading", { name: "Not available here" })).toBeVisible();
  await expect(karaoke(page)).toHaveCount(0);
  expect(fixture.attemptReads()).toBe(0);
});

for (const name of ["Study", "Karaoke"] as const) {
  test(`Web2 ${name} opens once after a pending signed-in session`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    const release = await holdSession(page);
    try {
      await openSong(page);
      const songUrl = page.url();
      await expect(activityLink(page, name)).toBeVisible();
      await activityLink(page, name).click();
      await expect(page).toHaveURL(songUrl);
      expect(fixture.signInRequests).toEqual([]);
      release();
      if (name === "Study") {
        await readyStudy(page);
        expect(fixture.counts.starts).toBe(1);
        expect(fixture.counts.enrollmentRequests).toBe(0);
      } else {
        await expect(startKaraoke(page)).toBeEnabled();
        expect(fixture.attemptReads()).toBe(1);
      }
      await page.goBack();
      await expect(page).toHaveURL(songUrl);
      await expect(activityLink(page, name)).toBeVisible();
      await expect(study(page)).toHaveCount(0);
      await expect(karaoke(page)).toHaveCount(0);
      expect(fixture.signInRequests).toEqual([]);
    } finally {
      release();
    }
  });
}

test("a direct Study link waits for a slow session read and then opens", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private");
  await page.clock.install();
  const release = await holdSession(page);
  try {
    await page.goto(`${origin}/?study=${fixture.postId}#/songs`);
    const loading = page.getByText("Loading Study", { exact: true }).filter({ visible: true }).last();
    await expect(loading).toBeVisible();
    await page.clock.fastForward(20_000);
    await expect(loading).toBeVisible();
    await expect(page.getByRole("button", { name: /^try again$/i })).toHaveCount(0);
    release();
    await readyStudy(page);
    expect(fixture.counts.starts).toBe(1);
    expect(fixture.signInRequests).toEqual([]);
  } finally {
    release();
  }
});

test("a pending signed-out click starts one sign-in and preserves the activity", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private", true);
  const release = await holdSession(page);
  try {
    await openSong(page);
    const songUrl = page.url();
    await activityLink(page, "Study").click();
    await activityLink(page, "Study").click();
    await expect(page).toHaveURL(songUrl);
    expect(fixture.signInRequests).toEqual([]);
    release();
    await readyStudy(page);
    expect(new URL(page.url()).searchParams.get("study")).toBe(fixture.postId);
    expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
    await page.goBack();
    await expect(page).toHaveURL(songUrl);
    await expect(study(page)).toHaveCount(0);
  } finally {
    release();
  }
});

for (const [name, parameter] of [["Study", "study"], ["Karaoke", "sing"]] as const) {
  test(`retrying a failed sign-in opens the chosen ${name} song once`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private", true);
    await failFirstChallenge(page);
    await openSong(page);
    const songUrl = page.url();
    const historyLength = await page.evaluate(() => history.length);
    const dialog = page.getByRole("dialog", { name: "Couldn’t sign in" });
    await expect(page.getByRole("button", { name: "Sign in", exact: true }).first()).toBeEnabled();
    await activityLink(page, name).click();
    await expect(dialog.getByRole("alert")).toHaveText("Couldn’t sign in");
    await expect(page).toHaveURL(songUrl);

    await dialog.getByRole("button", { name: "Try again", exact: true }).click();
    if (name === "Study") await readyStudy(page);
    else await expect(startKaraoke(page)).toBeEnabled();
    expect(new URL(page.url()).searchParams.get(parameter)).toBe(fixture.postId);
    expect(fixture.signInRequests).toEqual([
      "/api/auth/challenge", "/api/auth/challenge", "/api/auth/verify",
    ]);
    expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);
    await page.goBack();
    await expect(page).toHaveURL(songUrl);
    await expect(activityLink(page, name)).toBeVisible();
  });
}

// A send that the wallet has not answered holds the wallet, in its own tab or in
// another. Sign-in must say so, and must work once the wallet is free.
test("a sign-in under an open send says that the wallet is busy in another tab", async ({ page, context }) => {
  await serveLearningEntry(page, "web2-private", true);
  await openSong(page);
  const other = await context.newPage();
  await other.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<p>Another tab</p>" }));
  await other.goto(new URL("/wallet", page.url()).href);
  await other.evaluate(() => new Promise<void>((held) => {
    void navigator.locks.request("pirate.wallet-account/1", () => {
      held();
      return new Promise<void>((release) => Object.assign(window, { release }));
    });
  }));
  const dialog = page.getByRole("dialog", { name: "Couldn’t sign in" });
  const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
  await expect(signIn).toBeEnabled();
  await signIn.click();
  await expect(dialog.getByText("Your wallet is busy in another tab.", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("wallet-busy.png") });
  await other.evaluate(() => (window as unknown as { release(): void }).release());
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByText("Signed in")).toBeVisible();
});

test("dismissing failed sign-in drops Study before a later header sign-in", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private", true);
  await failFirstChallenge(page);
  await openSong(page);
  const songUrl = page.url();
  const headerSignIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
  const dialog = page.getByRole("dialog", { name: "Couldn’t sign in" });
  await expect(headerSignIn).toBeEnabled();
  await activityLink(page, "Study").click();
  await expect(dialog.getByRole("alert")).toHaveText("Couldn’t sign in");
  await dialog.getByRole("button", { name: "Try again", exact: true }).press("Escape");
  await expect(dialog).toBeHidden();

  await headerSignIn.click();
  await expect(page.getByText("Signed in")).toBeVisible();
  await expect(page).toHaveURL(songUrl);
  await expect(activityLink(page, "Study")).toBeVisible();
  await expect(study(page)).toHaveCount(0);
  expect(fixture.counts.starts).toBe(0);
  expect(fixture.signInRequests).toEqual([
    "/api/auth/challenge", "/api/auth/challenge", "/api/auth/verify",
  ]);
});

test("retrying a failed session read after verification opens the chosen Study song", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private", true);
  await openSong(page);
  const songUrl = page.url();
  await expect(page.getByRole("button", { name: "Sign in", exact: true }).first()).toBeEnabled();
  await page.route(sessionUrl, (route) =>
    route.fulfill({ status: 503, json: { error: "fixture_session_unavailable" } }),
    { times: 1 },
  );
  const dialog = page.getByRole("dialog", { name: "Couldn’t sign in" });
  await activityLink(page, "Study").click();
  await expect(dialog.getByRole("alert")).toHaveText("Couldn’t sign in");
  await expect(page).toHaveURL(songUrl);

  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await readyStudy(page);
  expect(new URL(page.url()).searchParams.get("study")).toBe(fixture.postId);
  expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
});

test("Escape cancels a failed sign-in retry while the session recheck is pending", async ({ page }) => {
  let connections = 0;
  const fixture = await serveLearningEntry(page, "web2-private", true, async () =>
    ++connections === 1 ? "success" : "cancelled",
  );
  await openSong(page);
  const songUrl = page.url();
  const headerSignIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
  const dialog = page.getByRole("dialog", { name: "Couldn’t sign in" });
  const retryButton = dialog.getByRole("button", { name: "Try again", exact: true });
  await expect(headerSignIn).toBeEnabled();
  await page.route(sessionUrl, (route) =>
    route.fulfill({ status: 503, json: { error: "fixture_session_unavailable" } }),
    { times: 1 },
  );
  await activityLink(page, "Study").click();
  await expect(dialog.getByRole("alert")).toHaveText("Couldn’t sign in");
  expect(connections).toBe(1);
  expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);

  const release = await holdSession(page, 401);
  try {
    const recheck = page.waitForRequest(sessionUrl);
    await retryButton.click();
    await recheck;
    await retryButton.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.soft(headerSignIn).toBeEnabled({ timeout: 1000 });

    const lateResponse = page.waitForResponse(sessionUrl);
    release();
    const response = await lateResponse;
    expect(response.status()).toBe(401);
    await response.finished();
    await expect(headerSignIn).toBeEnabled();
    expect(connections).toBe(1);
    expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
    await expect(page).toHaveURL(songUrl);
    await expect(study(page)).toHaveCount(0);
  } finally {
    release();
  }
});

for (const failure of [503, "transport"] as const) {
  test(`a pending Study click can retry session failure ${failure} without opening MOSS`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    const release = await holdSession(page, failure);
    try {
      await openSong(page);
      const songUrl = page.url();
      await activityLink(page, "Study").click();
      await expect(page).toHaveURL(songUrl);
      release();
      await expect(page.getByText("Couldn’t check your sign-in")).toBeVisible();
      await expect(page).toHaveURL(songUrl);
      await expect(study(page)).toHaveCount(0);
      expect(fixture.counts.walletLoads).toBe(0);
      expect(fixture.signInRequests).toEqual([]);

      await activityLink(page, "Study").click();
      await readyStudy(page);
      expect(fixture.counts.starts).toBe(1);
      expect(fixture.counts.walletLoads).toBe(0);
      expect(fixture.signInRequests).toEqual([]);
    } finally {
      release();
    }
  });
}

// A refused session is a signed-out one, so the click goes on into sign-in.
test("a pending Study click whose session is refused starts one sign-in", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private");
  const release = await holdSession(page, 403);
  try {
    await openSong(page);
    const songUrl = page.url();
    await activityLink(page, "Study").click();
    await expect(page).toHaveURL(songUrl);
    expect(fixture.signInRequests).toEqual([]);
    release();
    await readyStudy(page);
    expect(new URL(page.url()).searchParams.get("study")).toBe(fixture.postId);
    expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
    expect(fixture.counts.starts).toBe(1);
    await expect(page.getByText("Couldn’t check your sign-in")).toHaveCount(0);
  } finally {
    release();
  }
});

for (const scenario of ["cancelling while signed out", "cancelling after a pending session", "using Back and Forward"] as const) {
  test(`Study intent clears after ${scenario} during the first MOSS prompt`, async ({ page }) => {
    let finishFirstConnect!: (outcome: "success" | "cancelled") => void;
    const firstConnect = new Promise<"success" | "cancelled">((resolve) => {
      finishFirstConnect = resolve;
    });
    let connections = 0;
    const fixture = await serveLearningEntry(page, "web2-private", true, async () => {
      connections++;
      return connections === 1 ? firstConnect : "success";
    });
    const release = scenario === "cancelling after a pending session" ? await holdSession(page) : undefined;
    const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
    try {
      const homeUrl = await openSong(page);
      const songUrl = page.url();
      const historyLength = await page.evaluate(() => history.length);
      if (!release) await expect(signIn).toBeEnabled();
      await activityLink(page, "Study").click();
      if (release) {
        await expect(page).toHaveURL(songUrl);
        expect(connections).toBe(0);
        release();
      }
      await expect.poll(() => connections).toBe(1);

      if (scenario === "using Back and Forward") {
        await page.goBack();
        await expect(page).toHaveURL(homeUrl);
        await page.goForward();
        await expect(page).toHaveURL(songUrl);
        finishFirstConnect("success");
      } else {
        finishFirstConnect("cancelled");
        await expect(signIn).toBeEnabled();
        expect(fixture.signInRequests).toEqual([]);
        if (!release) {
          await page.goBack();
          await expect(page).toHaveURL(homeUrl);
          await expect(page.getByRole("heading", { name: "Study browser fixture", exact: true })).toBeVisible();
          await page.goForward();
        }
        await expect(page).toHaveURL(songUrl);
        await signIn.click();
      }

      await expect(page.getByText("Signed in")).toBeVisible();
      await expect(page).toHaveURL(songUrl);
      expect(await page.evaluate(() => history.length)).toBe(historyLength);
      await expect(study(page)).toHaveCount(0);
      expect(fixture.counts.starts).toBe(0);
      expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
    } finally {
      release?.();
      finishFirstConnect("cancelled");
    }
  });
}

test("leaving the song cancels its pending activity even when Forward returns to the song", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private", true);
  const release = await holdSession(page);
  try {
    await openSong(page);
    const songUrl = page.url();
    await activityLink(page, "Study").click();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Study browser fixture", exact: true })).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(songUrl);
    release();
    await expect(page.getByRole("button", { name: "Sign in", exact: true }).first()).toBeEnabled();
    await expect(page).toHaveURL(songUrl);
    await expect(study(page)).toHaveCount(0);
    expect(fixture.signInRequests).toEqual([]);
  } finally {
    release();
  }
});

test.describe("practice link resilience", () => {
  test.describe.configure({ timeout: 55_000, mode: "parallel" });
  for (const kind of ["study", "sing"] as const) {
    test(`${kind} keeps its destination through slow community loading and retry`, async ({ page }) => {
      const fixture = await serveLearningEntry(page, "web2-private", true);
      const url = `${origin}/?${kind}=${fixture.postId}${kind === "study" ? "&lesson=fixture-lesson" : ""}#/songs`;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(origin + "/api/public/community", async route => {
        await held;
        await route.abort().catch(() => undefined);
      }, { times: 1 });
      try {
        await page.goto(url);
        await expect(page.getByLabel(kind === "study" ? "Loading Study" : "Loading karaoke", {exact: true}).filter({visible: true}).last()).toBeInViewport();
        await expect(page.getByRole("button", { name: /^try again$/i })).toBeVisible({ timeout: 32_000 });
        expect(fixture.signInRequests).toEqual([]);
        await page.getByRole("button", { name: /^try again$/i }).click();
        await expect(page.getByText(kind === "study" ? "Sign in to study" : "Sign in to sing", { exact: true }).first()).toBeVisible();
        await expect(page).toHaveURL(url);
        expect(fixture.counts.starts).toBe(0);
        expect(fixture.takeRequests).toEqual([]);
      } finally {
        release();
      }
    });

    test(`${kind} can recover a held account-bound song read without automatic writes`, async ({ page }) => {
      const fixture = await serveLearningEntry(page, "web2-private");
      const path = kind === "study" ? "/api/study/song?*" : "/api/public/posts/*/karaoke";
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(origin + path, async route => {
        await held;
        await route.abort().catch(() => undefined);
      }, { times: 1 });
      try {
        await page.goto(`${origin}/?${kind}=${fixture.postId}#/songs`);
        const retry = page.getByRole("button", { name: /^try again$/i });
        await expect(retry).toBeVisible({ timeout: 33_000 });
        expect(fixture.counts.starts).toBe(0);
        expect(fixture.takeRequests).toEqual([]);
        await retry.click();
        if (kind === "study") {
          await readyStudy(page);
          expect(fixture.counts.starts).toBe(1);
        } else {
          await expect(startKaraoke(page)).toBeEnabled();
          // The held first read failed before /api/karaoke/attempt; retry reads it once.
          expect(fixture.attemptReads()).toBe(1);
        }
        expect(fixture.takeRequests).toEqual([]);
      } finally {
        release();
      }
    });
  }

  test("only the visible Songs screen polls the feed", async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    let reads = 0;
    let liveReads = 0;
    page.on("request", request => {
      if (request.url() === origin + "/api/feed") reads++;
      if (request.url() === origin + "/api/live/posts") liveReads++;
    });
    await page.clock.install();
    await page.goto(`${origin}/?sing=${fixture.postId}#/songs`);
    await expect(startKaraoke(page)).toBeEnabled();
    const initial = reads;
    // The fixture needs one initial feed. A visible Songs screen would read
    // again within a second of that one being 15 seconds old.
    expect(initial).toBeGreaterThan(0);
    await page.clock.fastForward(16_000);
    await page.waitForTimeout(2300);
    expect(reads).toBe(initial);
    expect(liveReads).toBe(0);
    await page.getByRole("button", { name: /^(back|exit karaoke|close)$/i }).first().click();
    await expect(page).toHaveURL(origin + "/#/songs");
    await expect.poll(() => reads).toBeGreaterThan(initial);
    await expect.poll(() => liveReads).toBeGreaterThan(0);

    // Nor does a hidden tab, though Songs is what it would show.
    const show = (state: "hidden" | "visible") => page.evaluate(next => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
    await show("hidden");
    await page.waitForTimeout(300);
    const hidden = [reads, liveReads];
    await page.clock.fastForward(16_000);
    await page.waitForTimeout(2300);
    expect([reads, liveReads]).toEqual(hidden);
    await show("visible");
    await expect.poll(() => liveReads).toBeGreaterThan(hidden[1]!);
  });

  test("a Study lesson reads no broadcasts until Songs is back", async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    let liveReads = 0;
    page.on("request", request => { if (request.url() === origin + "/api/live/posts") liveReads++; });
    await page.clock.install();
    await page.goto(`${origin}/?study=${fixture.postId}#/songs`);
    await readyStudy(page);
    await page.clock.fastForward(16_000);
    await page.waitForTimeout(2300);
    expect(liveReads).toBe(0);
    await page.getByRole("button", { name: "Exit study" }).click();
    await expect(page).toHaveURL(origin + "/#/songs");
    await expect.poll(() => liveReads).toBeGreaterThan(0);
  });
});

test("an unknown session on a direct link requires a new check before opening practice", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private");
  await page.route(sessionUrl, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const url = `${origin}/?sing=${fixture.postId}#/songs`;
  await page.goto(url);
  const retry = page.getByRole("button", { name: /^try again$/i });
  await expect(retry).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
  expect(fixture.attemptReads()).toBe(0);
  await retry.click();
  await expect(startKaraoke(page)).toBeEnabled();
  await expect(page).toHaveURL(url);
  expect(fixture.attemptReads()).toBe(1);
  expect(fixture.signInRequests).toEqual([]);
});

test("exiting a pending direct Study link never starts the lesson when the session arrives", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-private");
  const release = await holdSession(page);
  try {
    await page.goto(`${origin}/?study=${fixture.postId}#/songs`);
    await page.getByRole("button", { name: "Exit study" }).click();
    await expect(page).toHaveURL(origin + "/#/songs");
    const finished = page.waitForResponse(sessionUrl);
    release();
    await (await finished).finished();
    await expect(page.getByRole("heading", { name: "Your songs", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Fixture song" })).toBeVisible();
    await expect(study(page)).toHaveCount(0);
    expect(fixture.counts.starts).toBe(0);
    await expect(page).toHaveURL(origin + "/#/songs");
  } finally {
    release();
  }
});

test("a stalled linked lesson can resume without starting a second lesson", async ({ page }) => {
  test.setTimeout(50_000);
  const fixture = await serveLearningEntry(page, "web2-private");
  await page.goto(`${origin}/?study=${fixture.postId}#/songs`);
  await readyStudy(page);
  const link = new URL(page.url());
  const lesson = link.searchParams.get("lesson");
  expect(lesson).toBeTruthy();
  expect(fixture.counts.starts).toBe(1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(origin + "/api/study/lessons/" + lesson, async route => {
    await held;
    await route.abort().catch(() => undefined);
  }, { times: 1 });
  try {
    await page.reload();
    const retry = page.getByRole("button", { name: /^(try again|retry)$/i });
    await expect(retry).toBeVisible({ timeout: 33_000 });
    await retry.click();
    await readyStudy(page);
    await expect(page).toHaveURL(link.href);
    expect(fixture.counts.starts).toBe(1);
  } finally {
    release();
  }
});

// Study's one request on a connection that hangs. Ways this can fail: the page
// loads for ever; Try again asks for something else, so that two lessons start.
for (const open of [true, false])
  test(`a stalled ${open ? "return to an open lesson" : "start of a new lesson"} can be tried again, for one lesson`, async ({ page }) => {
    test.setTimeout(50_000);
    const fixture = await serveLearningEntry(page, "web2-private"),
      url = `${origin}/?study=${fixture.postId}#/songs`;
    if (open) {
      await page.goto(url);
      await readyStudy(page);
      await page.goto("about:blank");
    }
    const asked: unknown[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(origin + "/api/study/lessons", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      asked.push(route.request().postDataJSON());
      if (asked.length > 1) return route.fallback();
      await held;
      await route.abort().catch(() => undefined);
    });
    try {
      await page.goto(url);
      const retry = page.getByRole("button", { name: /^(try again|retry)$/i });
      await expect(retry).toBeVisible({ timeout: 33_000 });
      expect(fixture.counts.starts).toBe(open ? 1 : 0);
      await retry.click();
      await readyStudy(page);
      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
      expect(fixture.counts.starts).toBe(1);
    } finally {
      release();
    }
  });

// After a return of the community the server can refuse a stored lesson for ever.
// Ways this can fail: the page only offers to try again; it takes away the lesson
// without a word; the new lesson is refused because the old one cannot be closed; a
// failed start leaves no way to a new lesson; a reader of Arabic gets English.
for (const [lang, words, action] of [
  ["en", "This lesson can’t be opened again", "New lesson"],
  ["ar", "لا يمكن فتح هذا الدرس مرة أخرى", "درس جديد"],
] as const)
  test(`a lesson that the server no longer opens gives way to a new one: ${lang}`, async ({ page }) => {
    const f = await serveLearningEntry(page, "web2-private");
    await page.goto(`${origin}/?study=${f.postId}&lang=${lang}#/songs`);
    await readyStudy(page);
    const linked = page.url();
    expect(new URL(linked).searchParams.get("lesson")).toBeTruthy();
    let fail = true;
    await page.route(/\/api\/study\/lessons([/?]|$)/, (route) => {
      if (f.counts.starts > 1) return route.fallback();
      if (route.request().method() === "POST" && route.request().url().endsWith("/lessons") &&
        // Asked to go on with an open lesson, the server refuses this one too.
        route.request().postDataJSON().resume !== true) {
        if (!fail) return route.fallback();
        fail = false;
        return route.fulfill({ status: 503, json: { error: "study_unavailable" } });
      }
      return route.fulfill({ status: 409, json: { error: "study_private_v5_entry_changed" } });
    });
    const start = study(page).getByRole("button", { name: action, exact: true });
    // By the lesson's own link, and by the song's.
    for (const url of [linked, `${origin}/?study=${f.postId}&lang=${lang}#/songs`]) {
      await page.goto("about:blank");
      await page.goto(url);
      const title = study(page).getByRole("heading", { name: words });
      await expect(title).toBeVisible();
      if (lang === "ar") await expect(title).toHaveAttribute("dir", "rtl");
      await expect(start).toBeVisible();
      expect(f.counts.starts).toBe(1);
    }
    await start.click();
    await expect.poll(() => fail).toBe(false);
    await expect(study(page).getByRole("heading", { name: "Couldn’t load this lesson" })).toBeVisible();
    await start.click();
    await readyStudy(page);
    expect(f.counts.starts).toBe(2);
  });

// A private start acknowledges its own lesson URL. It must not mount a second
// page or expose a lesson to a replacement session while accepting that reply.
test("private Study acknowledges its lesson once and rechecks a real reload", async ({ page }) => {
  const f = await serveLearningEntry(page, "web2-private");
  let songReads = 0, latest = 0, linked = 0;
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path === "/api/study/song") songReads++;
    if (path === "/api/study/lessons" && req.method() === "GET") latest++;
    if (path.startsWith("/api/study/lessons/")) linked++;
  });
  const entry = origin + "/?study=" + f.postId + "#/songs";
  await page.goto(entry);
  await readyStudy(page);
  const url = new URL(page.url());
  expect(url.searchParams.get("lesson")).toBeTruthy();
  expect({ songReads, latest, linked, starts: f.counts.starts })
    .toEqual({ songReads: 1, latest: 0, linked: 0, starts: 1 });
  await page.reload();
  await readyStudy(page);
  await expect(page).toHaveURL(url.href);
  expect({ songReads, latest, linked, starts: f.counts.starts })
    .toEqual({ songReads: 2, latest: 0, linked: 1, starts: 1 });
  await page.goto(entry);
  await readyStudy(page);
  await expect(page).toHaveURL(url.href);
  expect({ songReads, latest, linked, starts: f.counts.starts })
    .toEqual({ songReads: 3, latest: 0, linked: 1, starts: 1 });
});

for (const changed of ["account", "session", "signed-out", "unreachable", "malformed", "empty-csrf"] as const) {
  test("private Study holds the card if its owner changes after start: " + changed, async ({ page }) => {
    const f = await serveLearningEntry(page, "web2-private");
    let checked = 0;
    await page.route(sessionUrl, async (route) => {
      if (!f.counts.starts) return route.fallback();
      checked++;
      if (changed === "signed-out")
        return route.fulfill({ status: 401, json: { error: "session_required" } });
      if (changed === "unreachable") return route.abort();
      if (changed === "malformed") return route.fulfill({ status: 200, body: "not JSON" });
      return route.fulfill({ json: {
        authenticated: true,
        mossAddress: "0x" + (changed === "account" ? "4" : "7").repeat(40),
        csrf: changed === "session" ? "other-session" : changed === "empty-csrf" ? "" : "fixture-csrf",
        authorId: "0x" + "8".repeat(64),
        creator: null, pendingConnection: null, publicResults: "unavailable", publisher: false,
      } });
    });
    await page.goto(origin + "/?study=" + f.postId + "#/songs");
    await expect.poll(() => checked).toBeGreaterThan(0);
    const overlay = study(page);
    const button = changed === "unreachable" || changed === "malformed" ? /^(try again|retry)$/i : /sign in|connect/i;
    await expect(overlay.getByRole("button", { name: button }).first()).toBeVisible();
    await expect(page).toHaveURL(origin + "/?study=" + f.postId + "#/songs");
    await expect(overlay.getByRole("heading", { name: "Hold me close" })).toHaveCount(0);
    await expect(overlay.getByRole("button", { name: "Record", exact: true })).toHaveCount(0);
    expect(f.counts.starts).toBe(1);
  });
}

test("private Study retries an interrupted session check without a second start", async ({ page }) => {
  const f = await serveLearningEntry(page, "web2-private");
  let interrupted = false, reachable = false, starts = 0;
  page.on("request", req => {
    if (req.method() === "POST" && req.url() === origin + "/api/study/lessons") starts++;
  });
  await page.route(sessionUrl, async route => {
    if (!f.counts.starts || reachable) return route.fallback();
    interrupted = true;
    return route.abort();
  });
  const entry = origin + "/?study=" + f.postId + "#/songs";
  await page.goto(entry);
  const retry = study(page).getByRole("button", { name: /^(try again|retry)$/i });
  await expect(retry).toBeVisible();
  await expect(page).toHaveURL(entry);
  reachable = true;
  await retry.click();
  await readyStudy(page);
  expect(new URL(page.url()).searchParams.get("lesson")).toBeTruthy();
  expect(interrupted).toBe(true);
  expect(starts).toBe(1);
  expect(f.counts.starts).toBe(1);
});

test("private Study cannot replace the URL after exit during the final session check", async ({ page }) => {
  const f = await serveLearningEntry(page, "web2-private");
  let release!: () => void, waiting = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(sessionUrl, async route => {
    if (!f.counts.starts || waiting) return route.fallback();
    waiting = true;
    await held;
    await route.fallback();
  });
  try {
    const entry = origin + "/?study=" + f.postId + "#/songs";
    await page.goto(entry);
    await expect.poll(() => waiting).toBe(true);
    await expect(page).toHaveURL(entry);
    await page.getByRole("button", { name: "Exit study" }).click();
    await expect(page).toHaveURL(origin + "/#/songs");
    const reply = page.waitForResponse(sessionUrl);
    release();
    await (await reply).finished();
    await expect(page.getByRole("heading", { name: "Your songs", level: 1 })).toBeVisible();
    await expect(study(page)).toHaveCount(0);
    await expect(page).toHaveURL(origin + "/#/songs");
    expect(f.counts.starts).toBe(1);
  } finally {
    release();
  }
});

// The session was still this one when it was asked beside the lesson, and another
// tab had signed in by the time the lesson came: only a second question tells.
test("private Study does not show a lesson on a session answer older than the lesson", async ({ page }) => {
  const f = await serveLearningEntry(page, "web2-private");
  const entry = origin + "/?study=" + f.postId + "#/songs";
  await page.goto(entry);
  await readyStudy(page);
  let checks = 0, asked = false, first!: () => void;
  const answered = new Promise<void>(resolve => { first = resolve; });
  await page.route(url => url.pathname === "/api/study/lessons", async route => {
    asked = true;
    await answered;
    await new Promise(resolve => setTimeout(resolve, 300));
    await route.fallback();
  });
  await page.route(sessionUrl, async route => {
    if (!asked) return route.fallback();
    if (++checks === 1) {
      await route.fallback();
      return first();
    }
    return route.fulfill({ json: {
      authenticated: true, mossAddress: "0x" + "4".repeat(40), csrf: "another-session",
      authorId: "0x" + "9".repeat(64), creator: null, pendingConnection: null,
      publicResults: "unavailable", publisher: false,
    } });
  });
  await page.goto(entry);
  await expect(study(page).getByRole("button", { name: /sign in|connect/i })).toBeVisible();
  await expect(page).toHaveURL(entry);
  await expect(study(page).getByRole("button", { name: "Record", exact: true })).toHaveCount(0);
  expect(checks).toBe(2);
});

test("private Study rechecks an unlinked active lesson before showing a replaced session", async ({ page }) => {
  const f = await serveLearningEntry(page, "web2-private");
  const entry = origin + "/?study=" + f.postId + "#/songs";
  await page.goto(entry);
  await readyStudy(page);
  let latest = 0, checks = 0, asked = 0;
  page.on("request", req => {
    if (new URL(req.url()).pathname !== "/api/study/lessons") return;
    if (req.method() === "POST") asked++;
    else latest++;
  });
  await page.route(sessionUrl, async route => {
    if (!asked) return route.fallback();
    checks++;
    return route.fulfill({ json: {
      authenticated: true, mossAddress: "0x" + "7".repeat(40), csrf: "different-session",
      authorId: "0x" + "8".repeat(64), creator: null, pendingConnection: null,
      publicResults: "unavailable", publisher: false,
    } });
  });
  await page.goto(entry);
  await expect(study(page).getByRole("button", { name: /sign in|connect/i })).toBeVisible();
  await expect(page).toHaveURL(entry);
  await expect(study(page).getByRole("button", { name: "Record", exact: true })).toHaveCount(0);
  expect({ latest, checks, asked, starts: f.counts.starts }).toEqual({ latest: 0, checks: 1, asked: 1, starts: 1 });
});

// The speech service is asked only when a member records. Ways this can fail:
// the page reloads or ends the lesson, says that an answer is still being
// checked, or cannot record again when the service is back.
test("Study keeps the card and says so when recording is not possible, and records later", async ({ page }) => {
  const f = await serveLearningEntry(page, "web2-private");
  let opens = 0, uploads = 0, back = false;
  await page.route(url => /\/api\/study\/lessons\/[^/]+\/attempts(?:\/[^/]+\/audio)?$/.test(url.pathname), async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/audio")) {
      uploads++;
      return route.fulfill({ status: 503, json: { error: "community_service_unavailable" } });
    }
    opens++;
    if (!back) return route.fulfill({ status: 503, json: { error: "study_recording_unavailable" } });
    const held = await page.evaluate((at) => fetch(at, { headers: { "x-study-account": "0x" + "7".repeat(40) } }).then(reply => reply.json()), path.replace(/\/attempts$/, ""));
    return route.fulfill({ json: { lesson: held, attempt: {
      attemptId: "33333333-3333-4333-8333-333333333333", state: "ready", line: held.current.line,
      lesson: { lessonId: held.lessonId, presentationNumber: 1, takeNumber: 1 },
    } } });
  });
  await page.goto(origin + "/?study=" + f.postId + "#/songs");
  await readyStudy(page);
  const url = page.url(), card = study(page);
  const take = async () => {
    await card.getByRole("button", { name: "Record", exact: true }).click();
    await page.waitForTimeout(1200);
    await card.getByRole("button", { name: "Stop", exact: true }).click();
  };
  await take();
  await expect(card.getByText("Recording isn’t possible right now. Your lesson is kept. Try again.")).toBeVisible();
  await expect(card.getByText("Hold me close").first()).toBeVisible();
  await expect(card.getByRole("button", { name: "Record", exact: true })).toBeEnabled();
  await expect(page).toHaveURL(url);
  expect({ opens, uploads, starts: f.counts.starts }).toEqual({ opens: 1, uploads: 0, starts: 1 });
  back = true;
  await take();
  await expect.poll(() => ({ opens, uploads })).toEqual({ opens: 2, uploads: 1 });
  expect(f.counts.starts).toBe(1);
});

// The page opens on the quick answer, and the full one comes while the member
// is already singing or answering. Ways this can fail: the page is mounted
// again for equal values, for values this activity does not use, or because the
// full answer failed; the microphone or the connection is opened twice; an
// answer being spoken is dropped.
const lateAnswers = {
  equal: (full: CommunityCapabilities) => ({ json: full }),
  "different elsewhere": (full: CommunityCapabilities, activity: "Study" | "Karaoke") => ({
    json: {
      ...full, upload: true, publication: true, rewards: true, policyVersion: "later",
      ...(activity === "Study" ? { learningServiceMode: undefined } : { study: false, studyRuntime: undefined }),
    },
  }),
  failed: () => ({ status: 503, json: { error: "peer_unavailable" } }),
};
/** Marks the open page's own element, which a second mount would replace. */
const mark = (activity: ReturnType<typeof study>) =>
  activity.getByRole("main").evaluate((node) => { node.setAttribute("data-first-mount", ""); });
const marked = (activity: ReturnType<typeof study>) => activity.locator("[data-first-mount]");

/** One song with a real song file, a microphone and a scoring socket. */
async function serveKaraokeTake(page: Page) {
  const take = { sockets: 0, closed: 0, voice: 0, songFile: true };
  await page.addInitScript(() => {
    const devices = navigator.mediaDevices, open = devices.getUserMedia.bind(devices);
    devices.getUserMedia = (constraints) => {
      document.documentElement.dataset.microphones =
        String(Number(document.documentElement.dataset.microphones ?? 0) + 1);
      return open(constraints);
    };
    // The browser loads a worklet past the fixture's routes. Give it the same
    // built script, read through them.
    const load = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = async function (url, options) {
      const script = await (await fetch(url)).blob();
      return load.call(this, URL.createObjectURL(script), options);
    };
  });
  // One long line, so no score is due while the test runs.
  await page.route(origin + "/api/public/posts/*/karaoke", (route) => route.fulfill({ json: {
    lines: [{ lineId: "fixture-line", ordinal: 1, text: "Hold me close", startMs: 0, endMs: 50_000, words: [] }],
    segments: [],
  } }));
  await page.route(origin + "/api/karaoke/posts/*/instrumental", (route) =>
    take.songFile
      ? route.fulfill({ contentType: "audio/wav", body: fixtureInstrumentalWav(60_000) })
      : route.fulfill({ status: 503, json: { error: "peer_unavailable" } }));
  await page.route(origin + "/api/karaoke/tickets", (route) => route.fulfill({ json: {
    ticket: { body: { ticketId: "11111111-1111-4111-8111-111111111111" } },
    socketUrl: origin.replace("https:", "wss:") + "/attempt", proof: "fixture-proof",
  } }));
  await page.routeWebSocket(/\/attempt\?/, (socket) => {
    take.sockets++;
    socket.onClose(() => { take.closed++; });
    socket.onMessage((message) => { if (typeof message !== "string") take.voice++; });
    socket.send(JSON.stringify({ type: "ready", attemptId: "fixture-attempt", resumed: false }));
  });
  return take;
}

for (const [late, answer] of Object.entries(lateAnswers)) {
  test(`a Karaoke take goes on when the full answer comes late: ${late}`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    const release = await holdFullAnswer(page, origin, () => answer(fixture.capabilities, "Karaoke"));
    const take = await serveKaraokeTake(page);

    await openSong(page);
    await activityLink(page, "Karaoke").click();
    await startKaraoke(page).click();
    await expect.poll(() => take.voice, { timeout: 15_000 }).toBeGreaterThan(5);
    await mark(karaoke(page));

    await release();
    const before = take.voice;
    await expect.poll(() => take.voice, { timeout: 15_000 }).toBeGreaterThan(before + 10);
    await expect(marked(karaoke(page))).toHaveCount(1);
    expect({ sockets: take.sockets, closed: take.closed }).toEqual({ sockets: 1, closed: 0 });
    await expect(page.locator("html")).toHaveAttribute("data-microphones", "1");
    // It still knows that a take is running.
    await karaoke(page).getByRole("button", { name: "Exit karaoke", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Stop singing?" })).toBeVisible();
  });

  test(`a Study answer goes on when the full answer comes late: ${late}`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    const release = await holdFullAnswer(page, origin, () => answer(fixture.capabilities, "Study"));
    await openSong(page);
    await activityLink(page, "Study").click();
    await readyStudy(page);
    // The page has written its lesson into the address by now.
    await expect.poll(() => new URL(page.url()).searchParams.has("lesson")).toBe(true);
    await study(page).getByRole("button", { name: "Record", exact: true }).click();
    const stop = study(page).getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible();
    await mark(study(page));

    await release();
    await page.waitForTimeout(1000);
    await expect(marked(study(page))).toHaveCount(1);
    await expect(stop).toBeVisible();
    expect(fixture.counts.starts).toBe(1);
  });
}

// A song file that failed once was never asked for again, and a take that was
// left open offered Start over lyrics in the middle of the song.
test("Try again loads the song file again, and a take left open says Resume", async ({ page }) => {
  await serveLearningEntry(page, "web2-private");
  const take = await serveKaraokeTake(page);
  take.songFile = false;
  await openSong(page);
  await activityLink(page, "Karaoke").click();
  await startKaraoke(page).click();
  await expect(karaoke(page).getByText("Couldn’t play audio")).toBeVisible();
  take.songFile = true;
  await karaoke(page).getByRole("button", { name: "Try again", exact: true }).click();
  await expect
    .poll(() => karaoke(page).locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 15_000 })
    .toBeGreaterThan(0.5);
  expect(take.sockets).toBe(1);

  await page.route(origin + "/api/karaoke/attempt?*", (route) => route.fulfill({ json: {
    state: "open",
    ticket: { body: { ticketId: "11111111-1111-4111-8111-111111111111" } },
    socketUrl: origin.replace("https:", "wss:") + "/attempt", proof: "fixture-proof",
    elapsedMs: 20_000,
  } }));
  await karaoke(page).getByRole("button", { name: "Exit karaoke", exact: true }).click();
  await page.getByRole("dialog", { name: "Stop singing?" }).getByRole("button", { name: "Stop", exact: true }).click();
  await activityLink(page, "Karaoke").click();
  await expect(karaoke(page).getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
  await expect(startKaraoke(page)).toHaveCount(0);
});
