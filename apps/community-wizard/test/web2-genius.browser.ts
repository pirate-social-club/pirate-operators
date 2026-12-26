import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

test("optional song trivia opens from Speech and returns without exposing the saved token", async ({ page, context }, info) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    preVerifySpeech: false, preVerifyDns: true,
    genius: async request => request.headers.get("authorization") === "Bearer fixture-client-token"
      ? Response.json({ meta: { status: 200 }, response: { hits: [] } })
      : new Response(null, { status: 401 }),
  });
  try {
    f.filebase.accepted.set("fixture-storage", 3);
    await f.send("storage-save", { token: "fixture-storage", requestId: "a".repeat(32), baseGeneration: null });
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    const open = page.getByRole("button", { name: "Set up song trivia" });
    await open.click();
    const field = page.getByLabel("Genius client access token");
    await expect(field).toHaveAttribute("type", "password");
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    await open.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByText(/Posting a song does not start a quiz/)).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Posting a song does not start a quiz" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("genius-setup.png"), fullPage: true });
    await field.fill("declined-token");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Genius declined" })).toBeVisible();
    await expect(field).toHaveValue("");
    await field.fill("fixture-client-token");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Manage song trivia" })).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Manage song trivia" }).click();
    await expect(field).toHaveValue("");
    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(open).toBeVisible();
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
