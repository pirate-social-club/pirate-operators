import { expect, test, type Page } from "@playwright/test";
import { fixtureInstrumentalWav } from "../karaoke-e2e/fixture.ts";
import type { CommunityCapabilities } from "../src/api-contract.ts";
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
  await page.route(origin + "/api/capabilities", (route) => route.fulfill({ json: capabilities }));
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
  return { postId, takeRequests, signInRequests, attemptReads: () => attemptReads, counts: fixture.counts };
}

async function openSong(page: Page) {
  await page.goto(origin);
  await page.locator("[data-community-post]").getByRole("link", { name: "Fixture song", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture song", level: 1 })).toBeVisible();
}

async function holdSession(page: Page, failure?: 503 | 403 | "transport") {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(sessionUrl, async (route) => {
    await held;
    if (failure === "transport") return route.abort("failed");
    if (failure) return route.fulfill({ status: failure, json: { error: "fixture_session_unavailable" } });
    await route.fallback();
  }, { times: 1 });
  return release;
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

test("Web2 without private Karaoke hides the song action and refuses a direct link", async ({ page }) => {
  const fixture = await serveLearningEntry(page, "web2-disabled");
  await openSong(page);
  await expect(activityLink(page, "Study")).toBeVisible();
  await expect(activityLink(page, "Karaoke")).toHaveCount(0);
  await page.goto(`${origin}/?sing=${fixture.postId}`);
  await expect(page.getByRole("status").filter({ hasText: "Karaoke is unavailable in this community. You can still play this song." })).toBeVisible();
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

for (const failure of [503, 403, "transport"] as const) {
  test(`a pending Study click can retry session failure ${failure} without opening MOSS`, async ({ page }) => {
    const fixture = await serveLearningEntry(page, "web2-private");
    const release = await holdSession(page, failure);
    try {
      await openSong(page);
      const songUrl = page.url();
      await activityLink(page, "Study").click();
      await expect(page).toHaveURL(songUrl);
      release();
      await expect(page.getByText("Couldn’t check your sign-in. Please try again.")).toBeVisible();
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

for (const scenario of ["signed out", "pending session", "history traversal"] as const) {
  test(`first MOSS cancellation respects the originating Study navigation with ${scenario}`, async ({ page }) => {
    let cancelFirstConnect!: () => void;
    const firstConnect = new Promise<"cancelled">((resolve) => {
      cancelFirstConnect = () => resolve("cancelled");
    });
    let connections = 0;
    const fixture = await serveLearningEntry(page, "web2-private", true, async () => {
      connections++;
      return connections === 1 ? firstConnect : "success";
    });
    const release = scenario === "pending session" ? await holdSession(page) : undefined;
    const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
    try {
      await openSong(page);
      const songUrl = page.url();
      if (!release) await expect(signIn).toBeEnabled();
      await activityLink(page, "Study").click();
      if (release) {
        await expect(page).toHaveURL(songUrl);
        expect(connections).toBe(0);
        release();
      }
      await expect.poll(() => connections).toBe(1);
      const activityUrl = page.url();
      expect(new URL(activityUrl).searchParams.get("study")).toBe(fixture.postId);

      if (scenario === "history traversal") {
        await page.goBack();
        await expect(page).toHaveURL(songUrl);
        await page.goForward();
        await expect(page).toHaveURL(activityUrl);
        await expect(study(page).getByRole("heading", { name: "Sign in to study" })).toBeVisible();
      }

      cancelFirstConnect();
      await expect(signIn).toBeEnabled();
      expect(fixture.signInRequests).toEqual([]);
      if (scenario === "history traversal") {
        await expect(page).toHaveURL(activityUrl);
        return;
      }

      await expect(page).toHaveURL(songUrl);
      await signIn.click();
      await expect(page.getByText("Signed in. Choose a song to study or sing.")).toBeVisible();
      await expect(page).toHaveURL(songUrl);
      await expect(study(page)).toHaveCount(0);
      expect(fixture.counts.starts).toBe(0);
      expect(fixture.signInRequests).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
    } finally {
      release?.();
      cancelFirstConnect();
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
