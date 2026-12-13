import { expect, test } from "@playwright/test";
import { origin, serveCommunity } from "./community-fixture.ts";

test("Store is visible in the sidebar without opening a purchase flow", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  await page.goto(origin);
  const sidebar = page.getByRole("navigation", { name: "Main navigation" });
  const store = sidebar.getByText("Store", { exact: true });
  await expect(store).toBeVisible();
  await expect(store.locator("..").getByText("Coming soon", { exact: true })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: /Store/ })).toHaveCount(0);
  await expect(sidebar.getByRole("button", { name: /Store/ })).toHaveCount(0);
});
