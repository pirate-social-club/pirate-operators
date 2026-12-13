import { expect, test } from "@playwright/test";
import { communityId, origin, serveCommunity } from "./community-fixture.ts";

test("installed community uses its own images and clears them when removed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  const avatarUrl = "/api/public/community/avatar.jpg";
  const coverUrl = "/api/public/community/cover.jpg";
  let published = true;
  await page.route(origin + "/api/public/community", (route) =>
    route.fulfill({ json: {
      communityId,
      name: "Browser Fixture Community",
      ...(published ? { avatarUrl, coverUrl } : {}),
    } }),
  );
  const jpeg = await page.evaluate(() => document.createElement("canvas").toDataURL("image/jpeg").split(",")[1]!);
  await page.route(origin + "/api/public/community/*.jpg", (route) =>
    route.fulfill({ contentType: "image/jpeg", body: Buffer.from(jpeg, "base64") }),
  );
  await page.goto(origin + "/#/community");
  const avatar = page.getByRole('region', { name: 'Community overview' }).locator('img[src="' + avatarUrl + '"]').first();
  const banner = page.locator('[data-community-banner] img[src="' + coverUrl + '"]');
  for (const img of [avatar, banner]) {
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
  published = false;
  await page.reload();
  await expect(page.getByRole("heading", { name: "Browser Fixture Community" }).first()).toBeVisible();
  await expect(page.locator('img[src^="/api/public/community/"]')).toHaveCount(0);
});
