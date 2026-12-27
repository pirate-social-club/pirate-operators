import { expect, test, type Page } from "@playwright/test";
import { serveCapabilities } from "./capabilities-fixture.ts";
import { catalogAuthorId, catalogPostId, communityId, origin, policy, serveCommunity } from "./community-fixture.ts";

const songUrl = `${origin}/#song-${catalogPostId}`;
const menu = (page: Page) => page.getByRole("button", { name: "Post options" });
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true });

/** The server's side: what is saved shows in the next feed. */
async function serveOperator(page: Page, operator: boolean, video = false) {
  const saved = { title: "Published fixture song" as string | null, refuse: false, videos: 0 },
    calls: { path: string; csrf?: string; body: unknown }[] = [];
  await serveCommunity(page, true, false, false, "strict-origin", {
    songs: true,
    membership: false,
    operator,
    catalogTitle: () => saved.title,
  });
  if (video) await serveCapabilities(page, origin, {
    schema: "pirate.community-capabilities/1", policyVersion: policy,
    signIn: true, membership: false, creatorConnection: false, upload: false,
    publication: false, publicVideo: true, publicVideoPublishing: true,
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

const copyCid = (page: Page) => page.getByRole("menuitem", { name: "Copy IPFS CID", exact: true });
const proofUrl = origin + "/api/public/posts/" + catalogPostId + "/proof";
const audioCid = "bafkreifc2yn3rmqyexqzynj7fudqgdf73k3bmhwj7birrk7w7rqcgcerqy";
const proof = {
  schema: "pirate.community-publication-proof/1", transactionHash: "0x" + "5".repeat(64),
  post: {
    schema: "pirate.community-post/3", communityId, postId: catalogPostId, authorId: catalogAuthorId,
    revision: 1, media: [
      { role: "artwork", uri: "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku" },
      { role: "audio", uri: "ipfs://" + audioCid },
    ],
  },
};

for (const [width, operator] of [[320, true], [390, false], [390, true], [1280, true], [1280, false]] as const) {
  const view = (operator ? "owner-" : "member-") + width;
  test("song menu actions and fit for " + view, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await serveOperator(page, operator, true);
    await menu(page).click();
    const items = page.getByRole("menuitem");
    await expect(items).toHaveText([
      "Make a video", "Share", "Copy IPFS CID",
      ...(operator ? ["Edit song", "Withdraw song"] : []),
    ]);
    await expect(copyCid(page)).toBeInViewport({ ratio: 1 });
    await expect(items.last()).toBeInViewport({ ratio: 1 });
    const shot = await page.screenshot({
      path: test.info().outputPath(view + ".jpg"), type: "jpeg", quality: 82, animations: "disabled",
    });
    // Manual checks only upload files on failure. Keep the built fixture visible on success too.
    if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && process.env.GITHUB_WORKFLOW === "Draft checks")
      console.log("song-menu " + view + " " + shot.toString("base64"));
    await page.keyboard.press("Escape");
    await expect(menu(page)).toBeFocused();
  });
}

test("Copy IPFS CID writes only the audio CID on a phone and leaves the song open", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await serveOperator(page, false);
  await page.route(proofUrl, route => route.fulfill({ json: proof }));
  await menu(page).click();
  await copyCid(page).click();
  await expect(page.getByText("CID copied", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(audioCid);
  await expect(page).toHaveURL(songUrl);
  await expect(page.getByRole("menuitem")).toHaveCount(0);
});

test("Share copies the song address without fetching proof, failed CID actions never claim success", async ({ page }) => {
  await serveOperator(page, true);
  let reads = 0;
  await page.route(proofUrl, route => route.fulfill({ json: ++reads === 1 ? { ...proof, transactionHash: communityId } : proof }));
  const writes: string[] = [];
  await page.exposeFunction("copyText", (value: string) => {
    writes.push(value);
    if (value === audioCid) throw new Error("Permission denied");
  });
  await page.evaluate(() => {
    Object.defineProperty(window, "ClipboardItem", { value: undefined });
    Object.defineProperty(navigator, "share", { value: undefined });
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: (window as unknown as { copyText: (text: string) => Promise<void> }).copyText,
    } });
  });
  await menu(page).click();
  await page.getByRole("menuitem", { name: "Share" }).click();
  await expect(page.getByText("Link copied", { exact: true })).toBeVisible();
  expect(writes).toEqual([songUrl]);
  expect(reads).toBe(0);
  for (const expected of [[songUrl], [songUrl, audioCid]]) {
    await menu(page).click();
    await copyCid(page).click();
    const failed = page.getByText("Couldn’t copy the CID.", { exact: true });
    await expect(failed).toBeVisible();
    expect(writes).toEqual(expected);
    await expect(page.getByText("CID copied", { exact: true })).toHaveCount(0);
    if (expected.length === 1) await expect(failed).toBeHidden({ timeout: 10_000 });
  }
  expect(reads).toBe(2);
});
