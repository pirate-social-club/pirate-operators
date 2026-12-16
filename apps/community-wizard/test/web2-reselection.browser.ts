import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { skipTelegramStep } from "./telegram-step.ts";

test("post-reselection Wizard UI runs fresh Approval 3 then gen-2 installation-prepare and Approval 2 with zero new registration sends", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({
    publishing: true,
    signingOrigin,
    scriptedInstallation: true,
  });
  try {
    // Complete generation-1 install-first enrollment and registration via API.
    let view = await f.prepare();
    await f.send("authorize", { signature: await f.sign(view.challenge) });
    await f.install();
    await f.mine();
    view = await f.send("reconcile", {});
    const gen1Plan = view.installPlan!;
    assertTruthy(gen1Plan);
    const broadcastsAfterGen1 = f.broadcasts();

    // Branch B cutover: retire gen-1 installation and expired signing sidecars,
    // then run installation-reselect so installPlan and observation are cleared.
    f.retireScriptedInstallation();
    for (const file of [
      "web2-signing-sidecar.json",
      "web2-signing-selection.json",
      "web2-signing-accepted.json",
      "web2-signing-initialized.json",
    ]) {
      await rm(join(f.directory, file), { force: true });
    }
    view = await f.send("installation-reselect", {
      planId: gen1Plan.planId,
      planDigest: gen1Plan.planDigest,
    });
    expect(view.installPlan).toBeNull();
    expect(view.observation).toBeNull();
    await f.restart();

    // Pair the browser and wire the controlled MOSS iframe fixture.
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    const penpal = await readFile(
      new URL(import.meta.resolve("penpal")),
      "utf8",
    );
    const signedTypes: string[] = [];
    await context.exposeBinding("wizardFixtureAccount", () => ({
      status: "connected",
      network: "testnet",
      address: f.prepareInput.controller,
    }));
    await context.exposeBinding(
      "wizardFixtureSign",
      async (_, typed: unknown) => {
        const data = typed as { primaryType: string };
        signedTypes.push(data.primaryType);
        return { status: "success", signature: await f.sign(typed) };
      },
    );
    await context.route(signingOrigin + "/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
      if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))
        return route.fulfill({ status: 404 });
      await route.fulfill({
        contentType: file.endsWith(".html")
          ? "text/html"
          : file.endsWith(".css")
            ? "text/css"
            : "text/javascript",
        headers: {
          "referrer-policy": "strict-origin",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "cross-origin-opener-policy": "unsafe-none",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "permissions-policy":
            'publickey-credentials-get=(self "https://account.megaeth.com"), publickey-credentials-create=(self "https://account.megaeth.com")',
        },
        body: await readFile("apps/community-wizard/dist/" + file),
      });
    });
    await context.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        await route.fulfill({ contentType: "text/javascript", body: penpal });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script type="module">
          import {connect,WindowMessenger} from "/fixture-penpal.mjs";
          const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
            status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
            signData:async({data})=>window.wizardFixtureSign(data)
          }});
          const remote=await connection.promise; await remote.ready();
        </script>`,
      });
    });

    const initiateWindow = async (label: string) => {
      const opening = page.waitForEvent("popup");
      await page.getByRole("button", { name: label, exact: true }).click();
      const popup = await opening;
      if (!popup.isClosed()) await popup.waitForEvent("close");
    };
    const heading = (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true });

    await page.goto(f.origin + "/?setup=linux-web2");

    // Step 1 (Branch B): Fresh Approval 3 (Turn on publishing).
    await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Review limits" }).click();
    await initiateWindow("Approve");

    // Step 2 (Post-publishing !installRunning() branch): Wizard auto-runs
    // installation-prepare and lands on gen-2 Approval 2 (Install on this server).
    await expect(heading("Install on this server")).toBeVisible({
      timeout: 15_000,
    });
    const preparedGen2 = await f.state();
    expect(preparedGen2.publishing?.attached).toBe(true);
    expect(preparedGen2.publishing?.live).toBe(true);
    expect(preparedGen2.installPlan?.binding.generation).toBe(
      gen1Plan.binding.generation + 1,
    );
    expect(preparedGen2.installPlan?.planDigest).not.toBe(gen1Plan.planDigest);

    // Owner signs gen-2 Approval 2 -> install completes -> Your community is live.
    await initiateWindow("Approve");
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible({
      timeout: 15_000,
    });

    const liveState = await f.state();
    expect(liveState.observation?.state).toBe("running");
    expect(liveState.installPlan?.binding.generation).toBe(
      gen1Plan.binding.generation + 1,
    );
    expect(signedTypes).toEqual([
      "OwnerPublishingAuthorization",
      "InstallationPlan",
    ]);
    expect(f.broadcasts()).toBe(broadcastsAfterGen1);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

function assertTruthy(value: unknown): asserts value {
  if (!value) throw new Error("expected truthy value");
}
