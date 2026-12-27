import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { geniusToken, routerToken, triviaProviders } from "../../../test/fixtures/trivia-providers.ts";
import { goLive, openSettings, settingsRow } from "./web2-live.ts";

test("optional song trivia opens from Connections and returns without exposing the saved token", async ({ page, context }, info) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const { trivia } = triviaProviders();
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, telegram: false, trivia });
  try {
    await goLive(f);
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    await openSettings(page);
    const open = settingsRow(page, "Song trivia");
    await open.click();
    const field = page.getByLabel("Genius client access token");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await expect(field).toHaveAttribute("type", "password");
    await button("Cancel").click();
    await open.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByText(/Posting a song does not start a quiz/)).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Posting a song does not start a quiz" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("genius-setup.png"), fullPage: true });
    await field.fill("declined-token");
    await button("Continue").click();
    await expect(page.getByRole("alert").filter({ hasText: "Genius declined" })).toBeVisible();
    await expect(field).toHaveValue("");
    await field.fill(geniusToken);
    await button("Continue").click();
    await page.getByLabel("OpenRouter API key").fill(routerToken);
    await button("Check key").click();
    await button("Model, Choose a model").click();
    await page.getByRole("button", { name: /GPT-6.3 Astra/ }).click();
    await button("Save").click();
    await expect(open).toContainText("Saved, off");
    await page.reload();
    await openSettings(page);
    await open.click();
    await button("Replace Genius").click();
    await expect(field).toHaveValue("");
    expect(await page.content()).not.toContain(geniusToken);
    await button("Cancel").click();
    await button("Disconnect trivia").click();
    await button("Disconnect").click();
    await expect(open).toContainText("Not connected");
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
