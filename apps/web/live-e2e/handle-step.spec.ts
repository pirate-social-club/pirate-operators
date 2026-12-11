// The .pirate handle step in the actual built App, with /api/pirate-names/*
// answered in the claim service's exact shapes. No claim service, signing or
// chain call runs; the backend route and session proxy are a separate lane.
import { test, expect } from "@playwright/test";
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

test("a handle the chain takes over ten minutes to confirm is never called a failure", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  let settled = false, reads = 0;
  await page.route(`${origin}/api/pirate-names/claims/*`, route => {
    reads++;
    return settled ? route.fallback()
      : route.fulfill({ json: fixtureClaim("quiet-harbor-4821", "pending") });
  });
  await page.goto(origin + "/#/");

  const offer = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(offer.getByText("Available.")).toBeVisible();
  await offer.getByRole("button", { name: "Get handle" }).click();
  await expect(offer.getByRole("button", { name: "Getting your handle…" })).toBeVisible();
  for (let minute = 1; minute <= 12; minute++) {
    const before = reads;
    await page.clock.fastForward(60_000);
    await expect.poll(() => reads, { message: `still asking after ${minute} minutes` }).toBeGreaterThan(before);
    await expect(offer.getByText(slowConfirm)).toBeVisible();
    await expect(page.getByText(couldNotGet)).toHaveCount(0);
  }
  settled = true;
  await page.clock.fastForward(5_000);
  const ready = page.getByRole("dialog", { name: "Your handle is ready" });
  await expect(ready.getByText("quiet-harbor-4821.pirate")).toBeVisible();
});

test("the first post need not wait for a slow handle, and a refused one still says so", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await page.addInitScript(() => {
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      return key.startsWith("pirate.handle-offered/1:") ? "1" : original.call(this, key);
    };
  });
  await serve(page, true, false, true, "strict-origin", { membership: false, pirateNames: true });
  let refused = false;
  await page.route(`${origin}/api/pirate-names/claims/*`, route => refused
    ? route.fulfill({ status: 404, json: { error: "claim_not_found", message: "fixture refusal" } })
    : route.fulfill({ json: fixtureClaim("quiet-harbor-4821", "pending") }));
  await page.goto(origin + "/#/");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const required = page.getByRole("dialog", { name: "Choose your handle" });
  await expect(required.getByText("Available.")).toBeVisible();
  await required.getByRole("button", { name: "Get handle" }).click();
  await expect(required.getByRole("button", { name: "Getting your handle…" })).toBeVisible();
  await expect(required.getByRole("button", { name: "Continue without waiting" })).toHaveCount(0);
  await page.clock.fastForward(60_000);
  await expect(required.getByText(slowConfirm)).toBeVisible();
  await required.getByRole("button", { name: "Continue without waiting" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();

  refused = true;
  await page.reload();
  await expect(required.getByRole("button", { name: "Getting your handle…" })).toBeVisible();
  await page.clock.fastForward(5_000);
  await expect(required.getByText(couldNotGet)).toBeVisible();
});
