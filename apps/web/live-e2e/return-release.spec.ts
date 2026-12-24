import { expect, test, type Page } from "@playwright/test";
import { origin, serveCommunity } from "./community-fixture.ts";

const wallet = "0x" + "ab".repeat(20);
/** The server's side: what is started is no longer held. */
async function serveReturn(page: Page, operator: boolean, held = ["broadcasts", "payouts", "drawings"]) {
  const state = { held, offerId: "drawing_01", refuse: null as null | { status: number; error: string } },
    calls: { csrf?: string; body: unknown }[] = [];
  let reads = 0;
  const view = () => ({ held: state.held, drawings: state.held.includes("drawings")
    ? [{ offerId: state.offerId, cutoffAt: 1_800_000_000_000, entries: [{ accountId: "a", wallet }] },
      { offerId: "drawing_09", cutoffAt: null, entries: null }] : [] });
  await serveCommunity(page, true, false, false, "strict-origin", { songs: true, membership: false, operator });
  await page.route("**/api/operator/return**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      reads++;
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
  expect(reads()).toBe(0);
});

test("the owner sees nothing on a site that never came back", async ({ page }) => {
  const { reads } = await serveReturn(page, true, []);
  await expect.poll(reads).toBeGreaterThan(0);
  await expect(page.getByRole("region", { name: "On hold" })).toHaveCount(0);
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
