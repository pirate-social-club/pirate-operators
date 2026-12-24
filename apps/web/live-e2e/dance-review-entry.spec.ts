import { expect, test, type Page } from "@playwright/test";
import { communityId, origin, serveCommunity } from "./community-fixture.ts";

// Ways the controller's way to the dances can fail:
// 1. More has no Manage, so the queue is found only on a song's Dances page.
// 2. Manage shows an old count after a review, or a zero.
// 3. A member who may not review sees Manage, or their page asks for the queue.
// 4. A failed read of the count takes Manage away, or signs the controller out.
const danceCapabilityV2 = {
  version: "pirate.dance-capability/2",
  communityId,
  captureProfile: "private-v2",
  media: {
    version: "pirate.community-media/1",
    purpose: "private-review",
    policyVersion: "pirate.dance-private/1",
    maximumBytes: 50 * 1024 * 1024,
  },
};
const review = (digit: string) => {
  const reviewId = "0x" + digit.repeat(64);
  return {
    version: "pirate.dance-operator-review/1",
    reviewId,
    revision: 1,
    communityId,
    songKey: "0x" + "d".repeat(64),
    songRevision: 1,
    audioSha256: "0x" + "e".repeat(64),
    reference: null,
    offerId: null,
    startSample: 0,
    durationSamples: 30 * 48_000,
    rubricText: "Do the whole dance.",
    mediaId: `00000000-0000-4000-8000-${reviewId.slice(-12)}`,
    reviewDeadlineMs: Date.now() + 86_400_000,
    state: "awaiting_review",
  };
};
async function open(page: Page, operator: boolean) {
  await serveCommunity(page, true, false, true, "strict-origin", {
    songs: true,
    membership: false,
    danceBootstrap: operator,
    operator,
    getDanceCapability: () => danceCapabilityV2,
  });
  const queue = { items: [review("1"), review("2"), review("3")], cursor: null as string | null, status: 200, reads: 0 };
  await page.route("**/api/dance/queue", (route) => {
    queue.reads++;
    return route.fulfill({
      status: queue.status,
      json: queue.status === 200
        ? { version: "pirate.dance-operator-queue/1", items: queue.items, cursor: queue.cursor, skipped: { count: 0, reasons: {} } }
        : { error: "dance_service_unavailable" },
    });
  });
  // Song names and pictures are extra: the queue works without them.
  await page.route("**/api/dance/catalogue*", (route) =>
    route.fulfill({ status: 503, json: { error: "dance_service_unavailable" } }));
  await page.goto(`${origin}/#/community`);
  return queue;
}
const manage = (page: Page) =>
  page.locator('[data-community-more-action="manage"]').filter({ visible: true });
const more = (page: Page) =>
  page.getByRole("button", { name: "More community options" }).filter({ visible: true }).click();

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["computer", { width: 1280, height: 800 }]] as const)
  test(`the controller reaches the dances to review from Manage on a ${size}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const queue = await open(page, true);
    await expect.poll(() => queue.reads).toBe(1);
    await more(page);
    await expect(manage(page)).toHaveText("Manage3");
    await page.screenshot({ path: info.outputPath(`manage-${size}.png`), animations: "disabled" });
    await manage(page).click();
    await expect(page.getByRole("heading", { name: "Queue" }).first()).toBeVisible();
    await expect(page.locator('[data-dance-owner="queue"]').getByRole("listitem")).toHaveCount(3);
    await page.screenshot({ path: info.outputPath(`queue-${size}.png`), animations: "disabled" });

    // Back on the page, the count is what waits now; nothing is not a number.
    queue.items = [];
    await page.goBack();
    await more(page);
    await expect(manage(page)).toHaveText("Manage");
  });

test("a member has no Manage, and nothing asks for the queue", async ({ page }) => {
  const queue = await open(page, false);
  await more(page);
  await expect(page.locator('[data-community-more-action="share"]').filter({ visible: true })).toBeVisible();
  await expect(manage(page)).toHaveCount(0);
  expect(queue.reads).toBe(0);
});

test("a count that cannot be read leaves Manage without one", async ({ page }) => {
  const queue = await open(page, true);
  await expect.poll(() => queue.reads).toBe(1);
  queue.status = 503;
  queue.items = [];
  await page.reload();
  await expect.poll(() => queue.reads).toBe(2);
  await more(page);
  await expect(manage(page)).toHaveText("Manage");
});
