import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// Revision contention: a second paired client runs a real action just before
// each page request, so the runner refuses the page's stale revision (409)
// before any effect. The page keeps the observation cadence and deadline for
// the same step, moves on at once when the other client has advanced the
// stage, and stops a one-shot step that keeps being refused. Ordinary
// recovery then sends exactly one registration. Two real tabs on one step
// must both reach the host, whichever of them is refused first.

type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;

/** An approved install whose apply took effect but whose reply was lost. */
async function lostApply(f: Fixture) {
  let view = await f.send("prepare", f.prepareInput);
  view = await f.send("authorize", { signature: await f.sign(view.challenge) });
  view = await f.send("installation-prepare", {});
  f.loseNextApplyReply();
  const lost = await f.post("install", {
    planId: view.installPlan!.planId,
    planDigest: view.installPlan!.planDigest,
    approved: true,
    installationSignature: await f.sign(view.installationChallenge),
  });
  expect(lost.status).not.toBe(200);
}

async function open(page: Page, f: Fixture) {
  await page.context().addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  await page.goto(f.origin + "/?setup=linux-web2");
}

const reason = (page: Page) =>
  page.locator("[data-reason]").getAttribute("data-reason", { timeout: 500 }).catch(() => null);

/** Requests to one action, timed from `start`, with their statuses. */
function record(page: Page, action: string) {
  const start = Date.now();
  const sent: number[] = [];
  const statuses: number[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/web2/" + action) sent.push(Date.now() - start);
  });
  page.on("response", (r) => {
    if (r.request().method() === "POST" && new URL(r.url()).pathname === "/api/web2/" + action) statuses.push(r.status());
  });
  return { sent, statuses };
}

const gaps = (times: number[]) => times.slice(1).map((t, i) => t - times[i]!);

test("sustained contention keeps the observation cadence and deadline; ordinary recovery registers once", async ({ page, context }) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await lostApply(f);
    f.reportInstallationUnavailable(true);
    expect((await f.send("installation-observe", {})).observation?.state).toBe("unavailable");
    await context.clock.install();
    let contend = true;
    await page.route("**/api/web2/installation-observe", async (route) => {
      if (contend) await f.send("installation-observe", {});
      await route.continue().catch(() => {});
    });
    const observe = record(page, "installation-observe");
    const redeems = record(page, "redeem");
    const installs = record(page, "install");
    await open(page, f);
    await expect(page.getByRole("heading", { level: 1, name: "Installing your community" })).toBeVisible();

    // Every request is refused; the same step is asked again only on the 3 s cadence.
    await page.waitForTimeout(10000);
    expect(observe.sent.length).toBeGreaterThanOrEqual(3);
    expect(observe.sent.length).toBeLessThanOrEqual(5);
    expect(observe.statuses.every((s) => s === 409)).toBe(true);
    for (const gap of gaps(observe.sent)) expect(gap).toBeGreaterThanOrEqual(2500);

    // Past the deadline (page clock moved, no timer fired), the next refused
    // round stops setup, and the page then stays quiet.
    await context.clock.setSystemTime(new Date((await page.evaluate(() => Date.now())) + 335_000));
    await expect.poll(() => reason(page), { timeout: 10000 }).toBe("Install was not confirmed.");
    const atStop = observe.sent.length;
    await page.waitForTimeout(7000);
    expect(observe.sent.length).toBe(atStop);
    expect([f.applies(), f.redeemDeliveries(), f.broadcasts()]).toEqual([1, 0, 0]);

    // Ordinary recovery: the other client stops and the host is back. Try
    // again observes it running; the foreground registration is sent once.
    contend = false;
    f.reportInstallationUnavailable(false);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => f.redeemDeliveries(), { timeout: 15000 }).toBe(1);
    await expect(page.getByRole("heading", { level: 1, name: "Registering your community" })).toBeVisible();
    await expect.poll(() => f.broadcasts()).toBe(1);
    expect([f.applies(), installs.sent.length, redeems.sent.length]).toEqual([1, 0, 0]);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("two tabs on the same step both reach the host within a few rounds", async ({ page, context }, info) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    // The host stays unavailable, so neither tab can leave the step.
    await lostApply(f);
    f.reportInstallationUnavailable(true);
    await f.send("installation-observe", {});
    // Both first requests leave together on the same revision, so one is
    // refused. A slow connection then keeps the tabs' rounds overlapping.
    let arrived = 0;
    let release = () => {};
    const bothArrived = new Promise<void>((resolve) => (release = resolve));
    await context.route("**/api/web2/installation-observe", async (route) => {
      if (++arrived === 2) release();
      await bothArrived;
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue().catch(() => {});
    });
    const second = await context.newPage();
    const tabs = [page, second].map((tab) => ({ tab, observe: record(tab, "installation-observe") }));
    await Promise.all(tabs.map(({ tab }) => open(tab, f)));
    // Twice each: one early success must not hide a tab that is then shut out.
    const reachedTwice = ({ observe }: (typeof tabs)[number]) => observe.statuses.filter((s) => s === 200).length >= 2;
    await expect.poll(() => tabs.every(reachedTwice), { timeout: 60000 }).toBe(true);
    await info.attach("two-tab-rounds.json", {
      body: JSON.stringify(tabs.map(({ observe }) => observe), null, 2),
      contentType: "application/json",
    });
    for (const { observe } of tabs) expect(observe.statuses.indexOf(200) + 1).toBeLessThanOrEqual(6);
    // Without a refusal the tabs never competed.
    expect(tabs.some(({ observe }) => observe.statuses.includes(409))).toBe(true);
    expect([f.applies(), f.redeemDeliveries(), f.broadcasts()]).toEqual([1, 0, 0]);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a competing client that advances the stage lets the page move on at once", async ({ page }) => {
  test.setTimeout(60000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await lostApply(f);
    f.reportInstallationUnavailable(true);
    await f.send("installation-observe", {});
    let calls = 0;
    // On the page's second observation the other client finds the host
    // running first, which settles the install and advances the stage.
    await page.route("**/api/web2/installation-observe", async (route) => {
      calls++;
      if (calls === 2) {
        f.reportInstallationUnavailable(false);
        expect((await f.send("installation-observe", {})).observation?.state).toBe("running");
      }
      await route.continue().catch(() => {});
    });
    let refusedAt = 0;
    let reconcileAt = 0;
    page.on("response", (r) => {
      if (r.url().endsWith("/api/web2/installation-observe") && r.status() === 409) refusedAt = Date.now();
    });
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/web2/reconcile") && !reconcileAt) reconcileAt = Date.now();
    });
    await open(page, f);
    await expect.poll(() => f.redeemDeliveries(), { timeout: 15000 }).toBe(1);
    // The registration step is new, so it runs straight after the refresh
    // that follows the refusal, not after an observation interval.
    expect(refusedAt).toBeGreaterThan(0);
    expect(reconcileAt - refusedAt).toBeGreaterThanOrEqual(0);
    expect(reconcileAt - refusedAt).toBeLessThan(1500);
    await expect.poll(() => f.broadcasts()).toBe(1);
    expect([calls, f.applies()]).toEqual([2, 1]);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a one-shot step refused on every attempt retries on the cadence, then stops; Try again sends it once", async ({ page }) => {
  test.setTimeout(90000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    // The host is recorded running with no registration yet, so the page's
    // next step is the foreground registration (a one-shot reconcile).
    await lostApply(f);
    expect((await f.send("installation-observe", {})).observation?.state).toBe("running");
    let contend = true;
    await page.route("**/api/web2/reconcile", async (route) => {
      if (contend) await f.send("installation-observe", {});
      await route.continue().catch(() => {});
    });
    const reconcile = record(page, "reconcile");
    await open(page, f);
    await expect.poll(() => reason(page), { timeout: 40000 }).toBe("Setup is continuing in another tab.");
    // First attempt plus five cadence retries, all refused before any effect.
    expect(reconcile.statuses).toEqual([409, 409, 409, 409, 409, 409]);
    for (const gap of gaps(reconcile.sent)) expect(gap).toBeGreaterThanOrEqual(2500);
    expect([f.redeemDeliveries(), f.broadcasts()]).toEqual([0, 0]);
    contend = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => f.redeemDeliveries(), { timeout: 15000 }).toBe(1);
    await expect.poll(() => f.broadcasts()).toBe(1);
    expect(f.applies()).toBe(1);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
