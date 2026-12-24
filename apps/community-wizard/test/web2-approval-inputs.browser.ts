import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

for (const issue of ["storage", "speech", "home", "resume"] as const)
  test("approval one stays hidden until the host clears " + issue, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const options = {
      serviceHomeMatched: true, signingOrigin: "https://signing.fixture.example", scriptedInstallation: true,
    };
    const f = await hostedWizardFixture(options);
    try {
      f.filebase.accepted.set("fixture-storage", 1);
      await f.send("storage-save", { requestId: "a".repeat(32), token: "fixture-storage", baseGeneration: null });
      if (issue === "resume") f.dropPrepareReply();
      const prepared = await f.prepare();
      expect(prepared.challenge === null).toBe(issue === "resume");
      if (issue === "home") {
        options.serviceHomeMatched = false;
        await f.restart();
      } else if (issue === "speech") {
        f.elevenlabs.unavailable = true;
        await f.send("speech-check", {});
        f.elevenlabs.unavailable = false;
      } else {
        f.filebase.unavailable = true;
        await f.send("storage-check", {});
        f.filebase.unavailable = false;
      }

      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
      await page.goto(f.origin + "/?setup=linux-web2");
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      if (issue === "home")
        await expect(page.getByText(/This server doesn’t match its signed installation/)).toBeVisible();
      else {
        const check = button("Check again");
        await expect(check).toBeVisible();
        // The saved key was not refused, so checking it is the only press until a new one is typed.
        if (issue === "speech") await expect(button("Save")).toHaveCount(0);
        await expect(button("Approve")).toHaveCount(0);
        await check.click();
        await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
      }
      await expect(button("Approve")).toHaveCount(issue === "home" ? 0 : 1);
      expect((await f.state()).controllerAuthorized).toBe(false);
      expect(await f.preparationCount()).toBe(1);
      await page.screenshot({ path: info.outputPath(issue + ".png") });
    } finally {
      await f.close();
      process.chdir(previous);
    }
  });
