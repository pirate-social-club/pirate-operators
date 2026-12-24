import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { goLive } from "./web2-live.ts";

// A community that comes back is registered and has its permission to publish, but
// no site runs on the new server. The page must install first: putting the
// permission in force before there is a plan does nothing, and is not tried again.
test("a community that comes back is installed before its permission is put in force", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, telegram: false });
  try {
    await goLive(f);
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    const posts: string[] = [];
    await page.route("**/api/web2/*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
      if (action !== "state") {
        posts.push(action);
        return route.fulfill({ status: 409, json: { error: "stop here", code: "web2_fixture_stop" } });
      }
      const response = await route.fetch(), reply = await response.json();
      // As a return leaves it.
      Object.assign(reply.view, { observation: null, installPlan: null });
      Object.assign(reply.view.publishing, { attached: false, activationPending: true, pending: true });
      return route.fulfill({ response, json: reply });
    });
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect.poll(() => posts[0], { timeout: 15_000 }).toBe("installation-prepare");
    expect(posts).not.toContain("publishing-reconcile");
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" }); // The page keeps asking for the state.
    await f.close();
    process.chdir(previous);
  }
});
