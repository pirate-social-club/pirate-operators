import { expect, test, type Page } from "@playwright/test";
import { catalogPostId, origin, serveCommunity } from "./community-fixture.ts";

const songUrl = `${origin}/#song-${catalogPostId}`;
const menu = (page: Page) => page.getByRole("button", { name: "Post options" });
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true });

/** The server's side: what is saved shows in the next feed. */
async function serveOperator(page: Page, operator: boolean) {
  const saved = { title: "Published fixture song" as string | null, refuse: false, videos: 0 },
    calls: { path: string; csrf?: string; body: unknown }[] = [];
  await serveCommunity(page, true, false, false, "strict-origin", {
    songs: true,
    membership: false,
    operator,
    catalogTitle: () => saved.title,
  });
  await page.route("**/api/operator/songs/**", async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname.replace(
        `/api/operator/songs/${catalogPostId}/`,
        "",
      );
    if (request.method() === "GET" && path === "withdraw")
      return route.fulfill({ json: { videos: saved.videos } });
    const body = request.postDataJSON() as { title?: string };
    calls.push({ path, csrf: request.headers()["x-csrf-token"], body });
    if (saved.refuse)
      return route.fulfill({ status: 403, json: { error: "song_operator_required" } });
    saved.title = path === "title" ? body.title! : null;
    return route.fulfill({ json: { postId: catalogPostId } });
  });
  await page.goto(songUrl);
  await expect(heading(page, "Published fixture song")).toBeVisible();
  return { saved, calls };
}

test("a member who is not the operator is offered neither action", async ({ page }) => {
  await serveOperator(page, false);
  await menu(page).click();
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /edit song|withdraw/i })).toHaveCount(0);
});

test("the operator corrects the title, and a refusal keeps the dialog open", async ({ page }) => {
  const { saved, calls } = await serveOperator(page, true);
  await menu(page).click();
  await page.getByRole("menuitem", { name: "Edit song" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit song" }),
    save = dialog.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await dialog.getByLabel("Title").fill("Corrected title");
  await dialog.getByLabel("Artist").fill("The Tidewater");
  await page.screenshot({ path: test.info().outputPath("edit-song.png") });
  saved.refuse = true;
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "You can’t change this song. Reload and try again.",
  );
  saved.refuse = false;
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(heading(page, "Corrected title")).toBeVisible();
  expect(calls.at(-1)).toEqual({
    path: "title",
    csrf: "fixture-csrf",
    body: { title: "Corrected title", artist: "The Tidewater" },
  });
});

test("the operator withdraws the song and lands on a feed without it", async ({ page }) => {
  const { saved, calls } = await serveOperator(page, true);
  saved.videos = 2;
  await menu(page).click();
  await page.getByRole("menuitem", { name: "Withdraw song" }).click();
  const dialog = page.getByRole("dialog", { name: "Withdraw song" });
  await expect(dialog.getByText(/2 member videos made with it also leave this site\./)).toBeVisible();
  await expect(dialog.getByText(/The public record and independent copies may remain\./)).toBeVisible();
  saved.refuse = true;
  await dialog.getByRole("button", { name: "Withdraw" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByText(/“Published fixture song” leaves this site/)).toBeVisible();
  saved.refuse = false;
  await dialog.getByRole("button", { name: "Withdraw" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(`${origin}/#/`);
  await expect(page.getByText("Published fixture song")).toHaveCount(0);
  expect(calls).toEqual(Array(2).fill({ path: "withdraw", csrf: "fixture-csrf", body: {} }));
});
