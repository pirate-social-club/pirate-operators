// The .pirate handle step in the actual built App, with /api/pirate-names/*
// answered in the claim service's exact shapes. No claim service, signing or
// chain call runs; the backend route and session proxy are a separate lane.
import { test, expect, type Locator, type Page } from "@playwright/test";
import { chooseRelease } from "./community-controls.ts";
import { origin, ownerAuthorId, serveCommunity as serve } from "./community-fixture.ts";
import { fallbackUserName } from "../src/shell/fallback-name.ts";
import { fixtureClaim } from "../test/pirate-names-fixtures.ts";

test("first sign-in offers a prefilled handle once; the first post requires one and then continues", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  await page.goto(origin + "/#/");

  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(offer).toBeVisible();
  await expect(offer.getByLabel("Handle")).toHaveValue("quiet-harbor-4821");
  await expect(offer.getByText("Available.")).toBeVisible();
  await offer.getByRole("button", { name: /close/i }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // A public action without a handle opens the same sheet, with no close.
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const required = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(required).toBeVisible();
  await expect(required.getByRole("button", { name: /close/i })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(required).toBeVisible();
  await expect(required.getByText("Available.")).toBeVisible();
  await required.getByRole("button", { name: "Get handle" }).click();

  // Once the claim settles the sheet goes and the post form is there,
  // without a second press.
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();
  const claims = state.events.filter(event => event.path.startsWith("/api/pirate-names/claims"));
  expect(claims[0]).toEqual({ path: "/api/pirate-names/claims", method: "POST" });
  expect(claims.filter(event => event.method === "POST")).toHaveLength(1);

  // A reload neither offers again nor gates the next post.
  await page.goto(origin + "/#/");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("when the handle service fails, the post goes through without one", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    // This account was already offered the sheet on this device.
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      return key.startsWith("pirate.handle-offered/1:") ? "1" : original.call(this, key);
    };
  });
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  await page.route(`${origin}/api/pirate-names/suggest`, route =>
    route.fulfill({ status: 503, contentType: "application/json",
      body: JSON.stringify({ error: "suggestion_unavailable", message: "fixture outage" }) }));
  await page.goto(origin + "/#/");
  await expect(page.getByRole("button", { name: "Post", exact: true })).toBeEnabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const required = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(required.getByText("Couldn't get it right now. Try later from your profile.")).toBeVisible();
  await required.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();
});

test("claiming a .pirate handle and publishing a song credits the feed card to the claimed handle", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await serve(page, true, false, true, "strict-origin", {
    membership: false,
    pirateNames: true,
    ownerDisplayName: null,
    loseMasterAck: false,
  });
  await page.goto(origin + "/#/");

  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(offer).toBeVisible();
  await expect(offer.getByText("Available.")).toBeVisible();
  await offer.getByRole("button", { name: "Get handle" }).click();
  const ready = page.getByRole("dialog", { name: "Your handle is ready" });
  await expect(ready.getByText("quiet-harbor-4821.pirate")).toBeVisible({ timeout: 15_000 });
  await ready.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Claim settlement writes displayName once through the existing owner profile mutation.
  await expect.poll(() => state.profileMutations.length).toBe(1);
  expect(state.profileMutations[0]).toMatchObject({
    expectedRevision: 0,
    displayName: "quiet-harbor-4821.pirate",
    bio: null,
    avatarRef: null,
    coverRef: null,
  });

  // Publish the first song and confirm the feed card carries the claimed handle, not the fallback label.
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const composer = page.getByRole("main", { name: "Create a post", exact: true });
  await expect(composer).toBeVisible();
  await chooseRelease(page, "Morning Harbor Song", "morning.mp3", "A morning lyric line");
  await expect(composer.getByRole("button", { name: "Post", exact: true })).toBeEnabled();
  await composer.getByRole("button", { name: "Post", exact: true }).click();
  await expect(page.locator('[data-posted-song-status="processing"]')).toBeVisible();
  state.phase("published");
  await expect(page.getByRole("link", { name: "View song", exact: true })).toBeVisible({ timeout: 15_000 });

  await page.goto(origin + "/#/");
  const feedCard = page.locator("article[data-community-post]").filter({ hasText: "Morning Harbor Song" });
  await expect(feedCard).toBeVisible();
  await expect(feedCard).toContainText("quiet-harbor-4821.pirate");
  await expect(feedCard).not.toContainText(fallbackUserName(ownerAuthorId));

  // A reload is idempotent: zero extra profile mutations.
  await page.reload();
  await expect(page.locator("article[data-community-post]").filter({ hasText: "Morning Harbor Song" })).toContainText("quiet-harbor-4821.pirate");
  expect(state.profileMutations).toHaveLength(1);
});

test("a later sign-in with an already-consumed .pirate claim backfills an empty displayName on the feed card", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await serve(page, true, false, true, "strict-origin", {
    membership: false,
    pirateNames: true,
    ownerDisplayName: null,
    initialHandleClaim: fixtureClaim("tide-pool-1234", "consumed"),
    initialOwnerSong: true,
  });
  await page.goto(origin + "/#/");

  await expect.poll(() => state.profileMutations.length).toBe(1);
  expect(state.profileMutations[0]?.displayName).toBe("tide-pool-1234.pirate");

  const feedCard = page.locator("article").filter({ hasText: "Earlier owner song" });
  await expect(feedCard).toBeVisible();
  await expect(feedCard).toContainText("tide-pool-1234.pirate");
  await expect(feedCard).not.toContainText(fallbackUserName(ownerAuthorId));

  await page.reload();
  await expect(page.locator("article").filter({ hasText: "Earlier owner song" })).toContainText("tide-pool-1234.pirate");
  expect(state.profileMutations).toHaveLength(1);
});

test("a pre-existing profile displayName is kept when a .pirate handle is claimed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await serve(page, true, false, true, "strict-origin", {
    membership: false,
    pirateNames: true,
    ownerDisplayName: "Custom Artist",
    initialOwnerSong: true,
  });
  await page.goto(origin + "/#/");

  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(offer).toBeVisible();
  await expect(offer.getByText("Available.")).toBeVisible();
  await offer.getByRole("button", { name: "Get handle" }).click();
  const ready = page.getByRole("dialog", { name: "Your handle is ready" });
  await expect(ready.getByText("quiet-harbor-4821.pirate")).toBeVisible({ timeout: 15_000 });
  await ready.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const feedCard = page.locator("article").filter({ hasText: "Earlier owner song" });
  await expect(feedCard).toBeVisible();
  await expect(feedCard).toContainText("Custom Artist");
  await expect(feedCard).not.toContainText("quiet-harbor-4821.pirate");
  expect(state.profileMutations).toHaveLength(0);

  // Reloading with the consumed claim still preserves the pre-existing displayName.
  await page.reload();
  await expect(page.locator("article").filter({ hasText: "Earlier owner song" })).toContainText("Custom Artist");
  expect(state.profileMutations).toHaveLength(0);
});

test("a song posted before the claim sync initially shows the fallback label and fixes itself to the claimed handle after sync", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await serve(page, true, false, true, "strict-origin", {
    membership: false,
    pirateNames: true,
    ownerDisplayName: null,
    initialOwnerSong: true,
  });
  await page.goto(origin + "/#/");

  // Before the claim completes, the earlier song shows the fallback label ("User XXXXXX").
  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(offer).toBeVisible();
  const feedCard = page.locator("article").filter({ hasText: "Earlier owner song" });
  await expect(feedCard).toContainText(fallbackUserName(ownerAuthorId));
  expect(state.profileMutations).toHaveLength(0);

  // Claim the handle; the pre-existing song fixes itself to the handle without a reload.
  await expect(offer.getByText("Available.")).toBeVisible();
  await offer.getByRole("button", { name: "Get handle" }).click();
  const ready = page.getByRole("dialog", { name: "Your handle is ready" });
  await expect(ready.getByText("quiet-harbor-4821.pirate")).toBeVisible({ timeout: 15_000 });
  await ready.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await expect.poll(() => state.profileMutations.length).toBe(1);
  await expect(feedCard).toContainText("quiet-harbor-4821.pirate");
  await expect(feedCard).not.toContainText(fallbackUserName(ownerAuthorId));

  // Reload confirms persistence and idempotency.
  await page.reload();
  await expect(page.locator("article").filter({ hasText: "Earlier owner song" })).toContainText("quiet-harbor-4821.pirate");
  expect(state.profileMutations).toHaveLength(1);
});

const slowConfirm = "Still confirming your handle on testnet…";
const couldNotGet = "Couldn't get it right now. Try later from your profile.";

/** Claims the suggested handle in a service whose chain has not settled it yet. */
async function slowClaim(page: Page, sheet: Locator) {
  let state: "pending" | "consumed" | "expired-unconsumed" = "pending";
  await page.route(`${origin}/api/pirate-names/claims/*`, (route) =>
    route.fulfill({ json: fixtureClaim("quiet-harbor-4821", state) }));
  const read = () => page.waitForResponse((response) => response.url().includes("/api/pirate-names/claims/"));
  return {
    async claim() {
      await expect(sheet.getByText("Available.")).toBeVisible();
      const claimed = page.waitForResponse((response) => response.url().endsWith("/api/pirate-names/claims"));
      await sheet.getByRole("button", { name: "Get handle" }).click();
      await (await claimed).finished();
      await expect(sheet.getByRole("button", { name: "Getting your handle…" })).toBeVisible();
    },
    /** Moves the clock on one read at a time. A jump past the app's ten second
     * request limit would cancel whichever read is still on its way. */
    async pass(minutes: number) {
      for (let passed = 0; passed < minutes * 60_000; passed += 9_000) {
        const answered = read();
        await page.clock.fastForward(9_000);
        await (await answered).finished();
      }
    },
    become(next: typeof state) { state = next; },
  };
}

test("a handle the chain takes over ten minutes to confirm is never called a failure", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  const slow = await slowClaim(page, offer);
  await page.goto(origin + "/#/");
  await slow.claim();
  for (const minutes of [1, 5, 5]) {
    await slow.pass(minutes);
    await expect(offer.getByText(slowConfirm)).toBeVisible();
    await expect(page.getByText(couldNotGet)).toHaveCount(0);
  }
  slow.become("consumed");
  await slow.pass(0.1);
  const ready = page.getByRole("dialog", { name: "Your handle is ready" });
  await expect(ready.getByText("quiet-harbor-4821.pirate")).toBeVisible();
});

test("an optional sheet can be left while confirming, and the first post still waits for the handle", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  const sheet = page.getByRole("dialog", { name: "Choose your handle" });
  const slow = await slowClaim(page, sheet), leave = sheet.getByRole("button", { name: "Continue without waiting" });
  await page.goto(origin + "/#/");
  await slow.claim();
  await expect(leave).toHaveCount(0);
  await slow.pass(1);
  await expect(sheet.getByText(slowConfirm)).toBeVisible();
  await leave.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Posting is public, so the same claim is now worth waiting for.
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect(sheet.getByText(slowConfirm)).toBeVisible();
  for (const minutes of [1, 10]) {
    await slow.pass(minutes);
    await page.keyboard.press("Escape");
    await expect(sheet.getByText(slowConfirm)).toBeVisible();
    await expect(leave).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Close" })).toHaveCount(0);
  }
  // An account with a failed claim may go on without one, as before.
  slow.become("expired-unconsumed");
  await slow.pass(0.1);
  await expect(sheet.getByText(couldNotGet)).toBeVisible();
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();
});

test("a refused claim read says so at once", async ({ page }) => {
  await page.clock.install();
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  const slow = await slowClaim(page, offer);
  await page.route(`${origin}/api/pirate-names/claims/*`, (route) =>
    route.fulfill({ status: 404, json: { error: "claim_not_found", message: "fixture refusal" } }));
  await page.goto(origin + "/#/");
  await slow.claim();
  await page.clock.fastForward(5_000);
  await expect(offer.getByText(couldNotGet)).toBeVisible();
});

test("retry checks the same handle without claiming it and allows another edit", async ({ page }) => {
  const state = await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  const labels: string[] = [];
  await page.route(origin + "/api/pirate-names/quote**", route => {
    labels.push(new URL(route.request().url()).searchParams.get("label")!);
    if (labels.length === 1) return route.abort();
    if (labels.length === 3) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fallback();
  });
  await page.goto(origin + "/#/");
  const sheet = page.getByRole("dialog", { name: "Choose your handle" });
  const field = sheet.getByLabel("Handle");
  await expect(sheet.getByText("Available.")).toBeVisible();
  await field.fill("first-choice");
  const retry = sheet.getByRole("button", { name: "Try again" });
  await retry.click({ timeout: 5000 });
  await expect(field).toHaveValue("first-choice");
  await expect(sheet.getByText("Available.")).toBeVisible();
  await field.fill("second-choice");
  await expect(retry).toBeVisible();
  await field.fill("third-choice");
  await expect(sheet.getByText("Available.")).toBeVisible();
  expect(labels).toEqual(["first-choice", "first-choice", "second-choice", "third-choice"]);
  expect(state.events.filter(e => e.path === "/api/pirate-names/claims")).toHaveLength(0);
});

test("a failed availability check still lets the member continue to Post on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  await page.route(origin + "/api/pirate-names/quote**", route =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }));
  await page.goto(origin + "/#/");
  const sheet = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect(sheet.getByText("Available.")).toBeVisible();
  await sheet.getByLabel("Handle").fill("local-choice");
  await expect(sheet.getByRole("button", { name: "Try again" })).toBeVisible();
  await sheet.getByRole("button", { name: "Continue without a handle" }).click();
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();
});
