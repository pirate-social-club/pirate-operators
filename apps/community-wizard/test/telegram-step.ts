import { expect, type Page } from "@playwright/test";

/** Passes the optional Telegram step, which a host with Telegram setup offers
 * once the community is live and before the finish page. */
export async function skipTelegramStep(page: Page, timeout = 15_000) {
  await expect(page.getByRole("heading", { level: 1, name: "Connect Telegram", exact: true })).toBeVisible({ timeout });
  await page.getByRole("button", { name: "Skip", exact: true }).click();
}
