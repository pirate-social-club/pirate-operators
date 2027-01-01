import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { enroll } from "./web2-live.ts";

// The owner may leave once registration is recorded, and comes back for
// approval 3 when the operator has delivered publishing. The real Wizard server
// reads a scripted delivery here. The production check of the staged packet is
// covered by test/web2-production-paired-entry.test.ts.
test("the owner can leave after registration, and the page notices when publishing is ready", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  let delivery: "waiting" | "ready" | "invalid" = "waiting";
  const f = await hostedWizardFixture({
    holdRegistration: true,
    publishing: true,
    scriptedInstallation: true,
    async publishingDelivery() {
      if (delivery === "invalid") throw Error("fixture packet is invalid");
      return delivery;
    },
  });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    const start = Date.now();
    await context.clock.install({ time: start });
    let stateReads = 0;
    let actions = 0;
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname === "/api/web2/state") stateReads += 1;
      else if (pathname.startsWith("/api/web2/")) actions += 1;
    });
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const text = (value: string) => page.getByText(value, { exact: true });
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    const ordinaryTitle = "Set up your community · Pirate";
    const show = (visibility: "hidden" | "visible") =>
      page.evaluate((value) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
      }, visibility);
    const nextRead = async (trigger: () => Promise<unknown>) => {
      const before = stateReads;
      await trigger();
      // Real time also passes, so a slow run may add a read of its own.
      await expect.poll(() => stateReads).toBeGreaterThan(before);
    };
    const tick = () => context.clock.fastForward(15_000);

    // Approval 2 is done, but this page still has to send the registration.
    await enroll(f);
    await f.install();
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Registering your community")).toBeVisible();
    await expect
      .poll(async () => (await f.state()).enrollment?.operations.some((op) => op.kind === "registration"))
      .toBe(true);
    await expect(heading("Waiting for publishing")).toHaveCount(0);
    await f.mine();

    // The registration is recorded and publishing is not delivered.
    await expect(heading("Waiting for publishing")).toBeVisible({ timeout: 15_000 });
    await expect(text("Your community is registered. This page checks automatically for publishing access.")).toBeVisible();
    await expect(approve).toHaveCount(0);
    await expect(page).toHaveTitle(ordinaryTitle);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail: false }), `gap at ${width}`).toEqual([]);
    }

    await context.clock.fastForward(61_000);
    await expect(text("Publishing access is still missing. Reopen setup later on this server. You won’t need to register again.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open community" })).toHaveCount(0);
    await expect(approve).toHaveCount(0);

    // A reload keeps the page. It then only reads: not before 1 second, and
    // at once when the tab is shown again. Pause the clock across reload so
    // real time cannot shrink the measured window or mask a longer interval.
    // A timestamp sampled from the running page can be past by the time
    // pauseAt arrives. This target stays ahead for the entire test budget.
    await context.clock.pauseAt(start + test.info().timeout);
    await page.reload();
    await expect(heading("Waiting for publishing")).toBeVisible();
    actions = 0;
    const opened = stateReads;
    await context.clock.runFor(900);
    expect(stateReads).toBe(opened);
    await nextRead(() => context.clock.runFor(100));
    await context.clock.resume();
    const hidden = stateReads;
    await show("hidden");
    expect(stateReads).toBe(hidden);
    await nextRead(() => show("visible"));

    // A lost read keeps the page and says so until the next read succeeds.
    await page.route("**/api/web2/state", (route) => route.abort(), { times: 1 });
    await nextRead(tick);
    await expect(text("Reconnecting. Your setup is saved.")).toBeVisible();
    await expect(heading("Waiting for publishing")).toBeVisible();
    await nextRead(tick);
    await expect(text("Your community is registered. This page checks automatically for publishing access.")).toBeVisible();

    // A delivery that cannot be authenticated is not ready.
    delivery = "invalid";
    await nextRead(tick);
    expect((await f.state()).publishingDelivery).toBe("waiting");
    await expect(heading("Waiting for publishing")).toBeVisible();

    // An ended login says what to do, and stops the reads.
    await page.route("**/api/web2/state", (route) => route.fulfill({ status: 401, body: "Unavailable" }), { times: 1 });
    await nextRead(() => show("visible"));
    await expect(heading("Setup session ended")).toBeVisible();
    await expect(text("Reload to reconnect. If your session has expired, use a fresh setup link from this server.")).toBeVisible();
    await expect(page).toHaveTitle(ordinaryTitle);
    const ended = stateReads;
    await context.clock.fastForward(30_000);
    expect(stateReads).toBe(ended);
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(heading("Waiting for publishing")).toBeVisible();

    // Delivered publishing that has not started yet is the same wait.
    delivery = "ready";
    await page.route("**/api/web2/state", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.view.publishingTerms.validFrom = Math.floor(Date.now() / 1000) + 86_400;
      body.view.publishingTerms.expiresAt = body.view.publishingTerms.validFrom + 3_600;
      await route.fulfill({ response, json: body });
    }, { times: 1 });
    await nextRead(tick);
    await expect(heading("Waiting for publishing")).toBeVisible();
    await expect(approve).toHaveCount(0);

    await expect(page.getByText(/^Publishing access starts /)).toBeVisible();
    // Publishing becomes ready while the page is open.
    await expect(page).toHaveTitle(ordinaryTitle);
    await nextRead(tick);
    await expect(heading("Turn on publishing")).toBeVisible();
    await expect(approve).toBeVisible();
    await expect(page).toHaveTitle("Ready for approval 3");
    expect(actions).toBe(0);
    const ready = stateReads;
    await context.clock.fastForward(30_000);
    expect(stateReads).toBe(ready);

    // An owner who comes back later needs no tab title.
    await page.reload();
    await expect(heading("Turn on publishing")).toBeVisible();
    await expect(page).toHaveTitle(ordinaryTitle);
    await expect(page.locator("main details")).not.toHaveAttribute("open", "");
    expect(actions).toBe(0);
    const unprepared = await f.state();
    expect(unprepared.publishingDelivery).toBe("ready");
    // Opening the page has prepared nothing.
    expect(unprepared.publishing).toBeNull();
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
