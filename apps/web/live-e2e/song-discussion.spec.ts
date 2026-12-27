import { expect, test } from "@playwright/test";
import { catalogAudioPath, catalogPostId, origin, serveCommunity } from "./community-fixture.ts";

const songUrl = origin + "/#song-" + catalogPostId;

test("a cold song link plays on the first tap and opens activities with zero rewards", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await serveCommunity(page, false, false, false, "strict-origin", { songs: true });
  let audioReads = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === catalogAudioPath) audioReads++;
  });
  await page.goto(songUrl);
  const play = page.getByRole("button", { name: "Play Published fixture song", exact: true });
  await expect(play).toBeVisible();
  expect(audioReads).toBe(0);
  await play.click();
  await expect(page.locator("[data-song-time]")).toBeVisible();
  await expect.poll(() => audioReads).toBe(1);
  await expect.poll(() => page.locator("[data-song-player] audio")
    .evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeGreaterThan(0);
  expect(audioReads).toBe(1);
  await page.getByRole("button", { name: "Rewards, 0 activities" }).click({ timeout: 5000 });
  const sheet = page.getByRole("dialog", { name: "Rewards" });
  await expect(sheet.getByRole("link", { name: "Karaoke" })).toHaveAttribute("href", "/?sing=" + catalogPostId);
  await expect(sheet.getByRole("button", { name: "Lottery terms" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("visitor-activities.png") });
});
