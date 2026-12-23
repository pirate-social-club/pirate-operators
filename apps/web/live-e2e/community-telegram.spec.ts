import { expect, test } from "@playwright/test";
import { communityId, origin, serveCommunity } from "./community-fixture.ts";

test("an open community page drops the Telegram link once the bot is disconnected", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true });
  let bot: string | undefined = "@harborlightsbot";
  let opened = 0;
  let feeds = 0;
  await page.route(origin + "/api/public/community", (route) => {
    opened++;
    return route.fulfill({
      json: { communityId, name: "Browser Fixture Community", description: "Songs.", posts: [], telegramBot: bot },
    });
  });
  await page.route(origin + "/api/feed", (route) => {
    feeds++;
    return route.fulfill({
      json: { schema: "pirate.community-feed/1", communityId, posts: [], livePosts: [], telegramBot: bot },
    });
  });
  await page.clock.install();
  await page.goto(origin + "/#/community");
  const link = page.getByRole("link", { name: "Open Practice on Telegram" });
  await expect(link).toHaveAttribute("href", "https://t.me/harborlightsbot");
  await page.clock.runFor(17_000);
  await expect.poll(() => feeds).toBe(1);
  await expect(link).toBeVisible();
  bot = undefined;
  await page.clock.runFor(17_000);
  await expect(link).toHaveCount(0);
  expect(opened).toBe(1);
  expect(feeds).toBe(2);
});
