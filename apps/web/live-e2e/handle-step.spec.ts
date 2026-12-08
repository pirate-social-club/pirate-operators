// The .pirate handle step in the actual built App, with /api/pirate-names/*
// answered in the claim service's exact shapes. No claim service, signing or
// chain call runs; the backend route and session proxy are a separate lane.
import { test, expect } from "@playwright/test";
import { origin, serveCommunity as serve } from "./community-fixture.ts";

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
