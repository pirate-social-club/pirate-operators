import { expect, test, type Page } from "@playwright/test";
import { origin, serveCommunity } from "./community-fixture.ts";

const wallet = "0x" + "ab".repeat(20);
/** The server's side: what is started is no longer held. */
async function serveReturn(page: Page, operator: boolean, held = ["broadcasts", "payouts", "drawings"],
  lostLives?: { payer: string; paid: boolean; orderRef: string }[]) {
  const state = { held, lostLives, unread: false, offerId: "drawing_01", refuse: null as null | { status: number; error: string } },
    calls: { csrf?: string; body: unknown }[] = [];
  let reads = 0;
  const view = () => ({ held: state.held, lostLives: state.lostLives, drawings: state.held.includes("drawings")
    ? [{ offerId: state.offerId, cutoffAt: 1_800_000_000_000, entries: [{ accountId: "a", wallet }] },
      { offerId: "drawing_09", cutoffAt: null, entries: null }] : [] });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true, membership: false, operator });
  await page.route("**/api/operator/return**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      reads++;
      if (state.unread) return route.fulfill({ body: "{" });
      return route.fulfill({ json: view() });
    }
    const body = request.postDataJSON() as { work: string };
    calls.push({ csrf: request.headers()["x-csrf-token"], body });
    if (state.refuse) return route.fulfill({ status: state.refuse.status, json: { error: state.refuse.error } });
    state.held = state.held.filter((work) => work !== body.work);
    return route.fulfill({ json: view() });
  });
  await page.goto(`${origin}/#/settings`);
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "View profile" })).toBeVisible();
  return { state, calls, reads: () => reads };
}

test("a member is not shown what is on hold, and does not ask for it", async ({ page }) => {
  const { reads } = await serveReturn(page, false);
  await expect(page.getByRole("region", { name: "On hold" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Live orders" })).toHaveCount(0);
  expect(reads()).toBe(0);
});

test("the owner sees nothing on a site that never came back", async ({ page }) => {
  const { reads } = await serveReturn(page, true, []);
  await expect.poll(reads).toBeGreaterThan(0);
  await expect(page.getByRole("region", { name: "On hold" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Live orders" })).toHaveCount(0);
});

test("unresolved Live orders survive the last release and reload until individually closed", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const first = { payer: wallet, paid: true, orderRef: "0x" + "a".repeat(64) };
  const second = { ...first, orderRef: "0x" + "a".repeat(63) + "b" };
  const reserved = { payer: wallet, paid: false, orderRef: "c".repeat(64) };
  const { state, calls } = await serveReturn(page, true, ["broadcasts"], [first, second, reserved]);
  const orders = page.getByRole("region", { name: "Live orders" });
  const hold = page.getByRole("region", { name: "On hold" });
  await hold.getByRole("button", { name: "Start broadcasts" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Start broadcasts" }).click();
  await expect(hold).toHaveCount(0);
  const check = async () => {
    await expect(orders).toContainText("Don’t ask anyone to pay again.");
    await expect(orders).toContainText(second.orderRef);
    await expect(orders).toContainText(reserved.orderRef);
    await expect(orders).toContainText("doesn’t confirm whether they paid");
    await expect(orders).toContainText(wallet);
    await expect(orders.locator("a,button")).toHaveCount(0);
    expect(await orders.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  };
  await check();
  await expect(orders).toContainText(first.orderRef);
  await page.reload();
  await check();
  await expect(orders).toContainText(first.orderRef);

  state.unread = true;
  await page.reload();
  await expect(page.getByText("Couldn’t check what is on hold.")).toBeVisible();
  state.unread = false;
  state.lostLives = [second, reserved];
  await page.getByRole("button", { name: "Check again" }).click();
  await check();
  await expect(orders).not.toContainText(first.orderRef);
  expect(calls.map(call => call.body)).toEqual([{ work: "broadcasts" }]);
});

test("the owner starts each held work after its warning, and a changed drawing is shown again", async ({ page }) => {
  const { state, calls } = await serveReturn(page, true);
  const hold = page.getByRole("region", { name: "On hold" });
  await hold.getByRole("button", { name: "Start payouts" }).click();
  let dialog = page.getByRole("dialog", { name: "Start payouts" });
  await expect(dialog.getByText(/could be paid twice/)).toBeVisible();
  await dialog.getByRole("button", { name: "Not yet" }).click();
  expect(calls).toEqual([]);

  await hold.getByRole("button", { name: "Start payouts" }).click();
  state.refuse = { status: 403, error: "community_owner_required" };
  await dialog.getByRole("button", { name: "Start payouts" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Only the owner can start this. Reload and try again.");
  state.refuse = null;
  await dialog.getByRole("button", { name: "Start payouts" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(hold.getByRole("button", { name: "Start payouts" })).toHaveCount(0);
  expect(calls.at(-1)).toEqual({ csrf: "fixture-csrf", body: { work: "payouts" } });

  await hold.getByRole("button", { name: "Start drawings" }).click();
  dialog = page.getByRole("dialog", { name: "Start drawings" });
  await expect(dialog.getByText(/drawing_01/)).toBeVisible();
  await expect(dialog.getByText(/missed its deadline cannot be completed/)).toHaveCount(2);
  await expect(dialog.getByText(/drawing_09/)).toBeVisible();
  await expect(dialog.getByRole("list", { name: "Entries" })).toHaveText(wallet);
  state.offerId = "drawing_02";
  state.refuse = { status: 409, error: "community_return_drawing_changed" };
  await dialog.getByRole("button", { name: "Start drawings" }).click();
  await expect(dialog.getByRole("alert")).toContainText("The drawings changed.");
  await expect(dialog.getByText(/drawing_02/)).toBeVisible();
  state.refuse = null;
  await dialog.getByRole("button", { name: "Start drawings" }).click();
  await expect(dialog).toHaveCount(0);
  expect(calls.at(-1)?.body).toEqual({ work: "drawings", offerIds: ["drawing_02", "drawing_09"] });
});
