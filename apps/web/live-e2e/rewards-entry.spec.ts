import { expect, test, type Page } from "@playwright/test";
import { origin, serveCommunity } from "./community-fixture.ts";

// Ways the payer's way to the winners can fail:
// 1. More has no Rewards for the wallet that pays, so the page is never found.
// 2. A member, or a controller who does not pay, sees Rewards.
// 3. Rewards opens something else.
const rewards = (page: Page) =>
  page.locator('[data-community-more-action="rewards"]').filter({ visible: true });
async function openMore(page: Page, who: { operator?: boolean; rewardsOperator?: boolean }) {
  await serveCommunity(page, true, false, false, "strict-origin", {
    songs: true, rewards: true, membership: false, ...who,
  });
  // What the page shows is tested in rewards.spec.ts. Here it only has to open.
  await page.route("**/api/operator/rewards**", (route) =>
    route.fulfill({ status: 503, json: { error: "fixture_unavailable" } }));
  await page.goto(`${origin}/#/community`);
  await page.getByRole("button", { name: "More community options" }).filter({ visible: true }).click();
  await expect(page.locator('[data-community-more-action="share"]').filter({ visible: true })).toBeVisible();
}

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["computer", { width: 1280, height: 800 }]] as const)
  test(`the wallet that pays the prizes finds the winners from More on a ${size}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await openMore(page, { rewardsOperator: true });
    await expect(rewards(page)).toHaveText("Rewards");
    await page.screenshot({ path: info.outputPath(`rewards-entry-${size}.png`), animations: "disabled" });
    await rewards(page).click();
    await expect(page).toHaveURL(`${origin}/operator/rewards`);
    await expect(page.getByRole("heading", { name: "Reward payments" })).toBeVisible();
  });

for (const [who, options] of [["a member", {}], ["a controller who does not pay", { operator: true }]] as const)
  test(`${who} has no Rewards in More`, async ({ page }) => {
    await openMore(page, options);
    await expect(rewards(page)).toHaveCount(0);
  });
