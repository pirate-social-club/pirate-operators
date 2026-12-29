// Real Settings, canvas, controller, receipt recovery and public profile.
// Only HTTP replies are simulated. Inspect the actual bytes sent by the browser.
import { expect, test, type Page } from "@playwright/test";
import { noHorizontalOverflow } from "./community-controls.ts";
import {
  communityId,
  origin,
  ownerAuthorId,
  serveCommunity,
} from "./community-fixture.ts";

const author = `/api/public/authors/${ownerAuthorId}`;
const avatarRef = `${author}/media/avatar/${"a".repeat(64)}.png`;
const coverRef = `${author}/media/cover/${"b".repeat(64)}.png`;
const text = { displayName: "Fixture member", bio: null };
const empty = { avatarRef: null, coverRef: null };
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

async function picture(
  page: Page,
  width: number,
  height: number,
  color: string,
) {
  const data = await page.evaluate(
    ([w, h, fill]) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const context = canvas.getContext("2d")!;
      context.fillStyle = fill;
      context.fillRect(0, 0, w, h);
      return canvas.toDataURL();
    },
    [width, height, color] as const,
  );
  return {
    name: "private.png",
    mimeType: "image/png",
    buffer: Buffer.from(data.split(",")[1]!, "base64"),
  };
}

async function editor(page: Page, existing = false) {
  const { accountId } = await serveCommunity(
    page,
    true,
    false,
    false,
    "strict-origin",
    {
      contentSecurityPolicy: "img-src 'self' data: blob:",
    },
  );
  const profile = {
    schema: "pirate.community-profile/1",
    communityId,
    authorId: ownerAuthorId,
    ...text,
    revision: 1,
    avatarRef: existing ? avatarRef : null,
    coverRef: existing ? coverRef : null,
  };
  const writes: Record<string, unknown>[] = [];
  let outcome: "lost" | "refused" | "gone" | "saved" = "lost";
  let receipt: {
    mutationId: string;
    profile: typeof profile;
    schema: string;
  } | null = null;
  await page.route(origin + author, (route) =>
    route.fulfill({ json: profile }),
  );
  await page.route(origin + "/api/profile/owner/mutations/*", (route) =>
    route.fulfill({
      json: {
        schema: "pirate.community-profile-receipt-read/1",
        receipt:
          receipt && route.request().url().endsWith(receipt.mutationId)
            ? receipt
            : null,
      },
    }),
  );
  await page.route(origin + "/api/profile/owner", async (route) => {
    const request = route.request();
    if (request.method() === "GET")
      return route.fulfill({
        json: {
          schema: "pirate.community-profile-owner/1",
          communityId,
          accountId,
          profile,
          capabilities: { metadata: true, handles: false, publicMedia: true },
        },
      });
    expect(request.method()).toBe("PUT");
    expect(request.headers()["x-csrf-token"]).toBe("fixture-csrf");
    const body = request.postDataJSON();
    writes.push(body);
    if (outcome === "refused")
      return route.fulfill({
        status: 409,
        json: { error: "profile_revision_conflict" },
      });
    if (outcome === "gone")
      return route.fulfill({
        status: 409,
        json: { error: "profile_media_unavailable" },
      });
    Object.assign(
      profile,
      outcome === "lost" ? { avatarRef, coverRef } : empty,
    );
    profile.revision++;
    receipt = {
      schema: "pirate.community-profile-mutation/1",
      mutationId: body.mutationId,
      profile: { ...profile },
    };
    if (outcome === "lost") return route.abort();
    return route.fulfill({ json: receipt });
  });
  if (existing) {
    const image = await picture(page, 4, 4, "blue");
    await page.route(origin + author + "/media/**", (route) =>
      route.fulfill({ contentType: "image/png", body: image.buffer }),
    );
  }
  await page.goto(origin + "/#/account");
  // Edit opens the editor, not a list to find it in.
  await page.getByRole("link", { name: "Edit", exact: true }).click();
  return {
    writes,
    respond(next: typeof outcome) {
      outcome = next;
    },
    save: button(page, "Save"),
  };
}

function checkPixels(
  value: unknown,
  width: number,
  height: number,
  pixel: number[],
) {
  const { rgbaBase64, ...metadata } = value as { rgbaBase64: string };
  expect(metadata).toEqual({ publicConsent: true, width, height });
  const pixels = Buffer.from(rgbaBase64, "base64");
  expect(pixels.length).toBe(width * height * 4);
  expect(pixels.equals(Buffer.alloc(pixels.length, Buffer.from(pixel)))).toBe(
    true,
  );
}

test("a chosen picture can be saved at once, a lost reply reconciles, and removal clears public images", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { writes, respond, save } = await editor(page);
  const avatar = await picture(page, 768, 1024, "red");
  const cover = await picture(page, 2000, 1000, "blue");
  for (const [kind, image] of [
    ["avatar", avatar],
    ["cover", cover],
  ] as const) {
    const chooser = page.waitForEvent("filechooser");
    await button(page, "Add " + kind).click();
    await (await chooser).setFiles(image);
    await expect(button(page, "Change " + kind)).toBeVisible();
    await expect(save).toBeEnabled();
  }
  expect(writes).toHaveLength(0);
  await noHorizontalOverflow(page);
  await page
    .getByRole("region", { name: "Profile media" })
    .screenshot({ path: test.info().outputPath("preview.png") });
  for (const [ref, image] of [
    [avatarRef, avatar],
    [coverRef, cover],
  ] as const)
    await page.route(origin + ref, (route) =>
      route.fulfill({ contentType: "image/png", body: image.buffer }),
    );
  await save.click();
  await expect(button(page, "Check save status")).toBeVisible();
  await expect(save).toBeDisabled();
  const { uploads, ...fields } = writes[0]!;
  expect(fields).toEqual({
    mutationId: expect.any(String),
    expectedRevision: 1,
    ...text,
    ...empty,
  });
  const media = uploads as Record<string, unknown>;
  expect(Object.keys(media).sort()).toEqual(["avatar", "cover"]);
  checkPixels(media.avatar, 384, 512, [255, 0, 0, 255]);
  checkPixels(media.cover, 1440, 720, [0, 0, 255, 255]);
  await button(page, "Check save status").click();
  await expect(page.getByText("Profile saved.")).toBeVisible();
  expect(writes).toHaveLength(1);

  const readBack = async (from: "profile" | "settings") => {
    // The cross leads back to where the page was opened.
    await button(page, "Close").click();
    if (from === "settings") await button(page, "View profile").click();
    const layout = page.locator("[data-profile-layout]");
    await expect(layout).toBeVisible();
    return layout.locator("img");
  };
  const images = await readBack("profile");
  await expect
    .poll(() =>
      images.evaluateAll((nodes: HTMLImageElement[]) =>
        nodes
          .filter((node) => node.naturalWidth)
          .map((node) => node.src)
          .sort(),
      ),
    )
    .toEqual([origin + avatarRef, origin + coverRef]);
  await page.goto(origin + "/#/settings");
  await button(page, "Edit profile").click();
  // The page itself has no Remove; pressing the picture offers it.
  await expect(page.getByText(/^Remove/)).toHaveCount(0);
  await button(page, "Change avatar").click();
  await expect(page.getByRole("menuitem")).toHaveText(["New picture", "Remove"]);
  await page.screenshot({ path: test.info().outputPath("menu.png") });
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  await expect(page.getByText("Avatar will be removed on save.")).toBeVisible();
  await expect(button(page, "Add avatar")).toBeFocused();
  // A picture that the community cannot keep has its own Remove.
  respond("gone");
  await save.click();
  await button(page, "Remove cover").click();
  respond("saved");
  await save.click();
  await expect(page.getByText("Profile saved.")).toBeVisible();
  expect(writes).toHaveLength(3);
  expect(writes[2]).toEqual({
    mutationId: expect.any(String),
    expectedRevision: 2,
    ...text,
    ...empty,
  });
  await expect(await readBack("settings")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("removed.png") });
});

test("bad files stay local and a rejected upload keeps the saved profile", async ({
  page,
}) => {
  const { writes, respond, save } = await editor(page, true);
  respond("refused");
  const input = page.getByLabel("Upload avatar", { exact: true });
  const file = await picture(page, 8, 4, "red");
  await input.setInputFiles({ ...file, buffer: Buffer.from("invalid") });
  await expect(
    page.getByText("Choose a JPEG, PNG or WebP image."),
  ).toBeVisible();
  await input.setInputFiles({ ...file, buffer: file.buffer.subarray(0, 16) });
  await expect(page.getByText(/That image didn’t work/)).toBeVisible();
  expect(writes).toHaveLength(0);
  // The same menu from the keyboard. Playwright starts to listen in the background,
  // so ask for the file window before the menu opens: a key press right after is too soon.
  const chooser = page.waitForEvent("filechooser");
  await button(page, "Change avatar").press("Enter");
  await expect(page.getByRole("menuitem", { name: "New picture", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await (await chooser).setFiles(file);
  await expect(page.getByText(/That image didn’t work/)).toHaveCount(0);
  await save.click();
  await expect(button(page, "Reload profile")).toBeVisible();
  expect(writes[0]).toMatchObject({ avatarRef: null, coverRef });
  const uploads = writes[0]!.uploads as Record<string, unknown>;
  expect(Object.keys(uploads)).toEqual(["avatar"]);
  checkPixels(uploads.avatar, 8, 4, [255, 0, 0, 255]);
  await expect(page.getByText("Profile saved.")).toHaveCount(0);
  await page
    .locator("[data-profile-editor]")
    .screenshot({ path: test.info().outputPath("refusal.png") });
  await button(page, "Reload profile").click();
  const form = page.locator("[data-profile-editor]");
  await expect(form.locator(`img[src="${origin + avatarRef}"]`)).toBeVisible();
  await expect(form.locator(`img[src="${origin + coverRef}"]`)).toBeVisible();
  expect(writes).toHaveLength(1);
});
