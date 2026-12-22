import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { enroll } from "./web2-live.ts";

async function checkWaitLayout(page: Page, label: string) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(setupLayoutProblems, { rail: false }), `${label} at ${width}`).toEqual([]);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function readElapsed(page: Page): Promise<number> {
  const locator = page.locator("[data-wait-elapsed]");
  await expect(locator).toBeVisible();
  await expect(locator).toHaveAttribute("aria-live", "off");
  const { raw, text } = await locator.evaluate((el) => ({
    raw: el.getAttribute("data-wait-elapsed"),
    text: (el.textContent ?? "").trim(),
  }));
  expect(raw).toMatch(/^\d+$/);
  const seconds = Number(raw);
  const match = text.match(/^Elapsed (\d+):([0-5]\d)$/);
  expect(match, `unexpected elapsed text "${text}"`).not.toBeNull();
  expect(Number(match![1]) * 60 + Number(match![2])).toBe(seconds);
  return seconds;
}

test("setup waits show live elapsed feedback, reset on kind and step changes, and emit no extra requests", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));

  let restartPlan: { planId: string; planDigest: string; installationId: string } | null = null;
  let restarts = 0;
  let markRestartEntered!: () => void;
  const restartEntered = new Promise<void>((resolve) => {
    markRestartEntered = resolve;
  });
  let releaseRestart!: () => void;
  const restartHeld = new Promise<void>((resolve) => {
    releaseRestart = resolve;
  });

  const f = await hostedWizardFixture({
    holdRegistration: true,
    publishing: true,
    scriptedInstallation: true,
    fundedEnrollment: true,
    telegram: false,
    activatePublishing: async () => {
      restarts += 1;
      if (restarts === 1) throw new Error("fixture restart failed");
      markRestartEntered();
      await restartHeld;
      return { ...restartPlan!, state: "running" as const };
    },
  });

  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await context.clock.install();

    let web2Requests = 0;
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.startsWith("/api/web2/")) {
        web2Requests += 1;
      }
    });

    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const rows = () =>
      page.locator('section[aria-busy="true"] ol > li').evaluateAll((items) =>
        items.map(
          (li) =>
            `${li.getAttribute("aria-current") ? "now" : li.querySelector(".text-success") ? "done" : "todo"} ${li.textContent!.trim()}`,
        ),
      );

    // 1. Plain wait: preparing (no <ol> steps).
    await enroll(f);
    let markPrepareEntered!: () => void;
    const prepareEntered = new Promise<void>((resolve) => {
      markPrepareEntered = resolve;
    });
    let releasePrepare!: () => void;
    const prepareHeld = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    await page.route(
      "**/api/web2/installation-prepare",
      async (route) => {
        markPrepareEntered();
        await prepareHeld;
        await route.continue();
      },
      { times: 1 },
    );

    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Getting your install ready")).toBeVisible();
    await prepareEntered;
    expect(await page.locator('section[aria-busy="true"] ol').count()).toBe(0);
    const prepareStart = await readElapsed(page);
    expect(prepareStart).toBeLessThan(15);
    await checkWaitLayout(page, "wait-preparing");

    const requestsBeforePrepareTick = web2Requests;
    await context.clock.fastForward(65_000);
    await expect.poll(() => readElapsed(page)).toBeGreaterThanOrEqual(prepareStart + 65);
    expect(web2Requests).toBe(requestsBeforePrepareTick);

    releasePrepare();
    await expect(heading("Install on this server")).toBeVisible({ timeout: 15_000 });

    // 2. Stepped wait: installing (starting host), then kind transition -> registering step 1 -> step 2.
    const preparedView = await f.state();
    const plan = preparedView.installPlan!;
    f.startSlowly(1);
    const installView = await f.send("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(preparedView.installationChallenge),
    });
    expect(installView.observation?.state).toBe("starting");

    let markInstallObserveEntered!: () => void;
    const installObserveEntered = new Promise<void>((resolve) => {
      markInstallObserveEntered = resolve;
    });
    let releaseInstallObserve!: () => void;
    const installObserveHeld = new Promise<void>((resolve) => {
      releaseInstallObserve = resolve;
    });
    await page.route(
      "**/api/web2/installation-observe",
      async (route) => {
        markInstallObserveEntered();
        await installObserveHeld;
        await route.continue();
      },
      { times: 1 },
    );

    let holdConfirmReconcile = true;
    let markConfirmEntered!: () => void;
    const confirmEntered = new Promise<void>((resolve) => {
      markConfirmEntered = resolve;
    });
    let releaseConfirm!: () => void;
    const confirmHeld = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    await page.route("**/api/web2/reconcile", async (route) => {
      const current = await f.state();
      const registration = (current.enrollment?.operations ?? []).find((op) => op.kind === "registration");
      if (holdConfirmReconcile && registration?.state === "dispatched") {
        holdConfirmReconcile = false;
        markConfirmEntered();
        await confirmHeld;
      }
      await route.continue();
    });

    let markTopupEntered!: () => void;
    const topupEntered = new Promise<void>((resolve) => {
      markTopupEntered = resolve;
    });
    let releaseTopup!: () => void;
    const topupHeld = new Promise<void>((resolve) => {
      releaseTopup = resolve;
    });
    await page.route(
      "**/api/web2/topup",
      async (route) => {
        markTopupEntered();
        await topupHeld;
        await route.continue();
      },
      { times: 1 },
    );

    await page.reload();
    await expect(heading("Installing your community")).toBeVisible({ timeout: 15_000 });
    await installObserveEntered;
    await expect.poll(() => rows()).toEqual(["done Setting up the app", "now Starting it"]);
    expect(await page.locator('section[aria-busy="true"] ol [data-wait-elapsed]').count()).toBe(0);
    const installStart = await readElapsed(page);
    expect(installStart).toBeLessThan(15);
    await checkWaitLayout(page, "wait-installing-stepped");

    const requestsBeforeInstallTick = web2Requests;
    await context.clock.fastForward(45_000);
    await expect.poll(() => readElapsed(page)).toBeGreaterThanOrEqual(installStart + 45);
    expect(web2Requests).toBe(requestsBeforeInstallTick);

    // Transition kind: installing -> registering (confirming step).
    f.startSlowly(0);
    releaseInstallObserve();
    await expect(heading("Registering your community")).toBeVisible({ timeout: 15_000 });
    const confirmingRows = [
      "done Recording your community",
      "now Waiting for the network to confirm",
      "todo Topping up network fees",
    ];
    await expect.poll(() => rows(), { timeout: 15_000 }).toEqual(confirmingRows);
    await confirmEntered;
    expect(await page.locator('section[aria-busy="true"] ol [data-wait-elapsed]').count()).toBe(0);
    // Elapsed timer must reset after kind and step transition.
    const confirmStart = await readElapsed(page);
    expect(confirmStart).toBeLessThan(15);
    await checkWaitLayout(page, "wait-registering-confirming");

    const requestsBeforeConfirmTick = web2Requests;
    await context.clock.fastForward(45_000);
    await expect.poll(() => readElapsed(page)).toBeGreaterThanOrEqual(confirmStart + 45);
    expect(await rows()).toEqual(confirmingRows);
    expect(web2Requests).toBe(requestsBeforeConfirmTick);

    // Transition step within registering: confirming (1) -> funding (2).
    const broadcastsBeforeFunding = f.broadcasts();
    const recipients = (await f.state()).recipients.length;
    expect(recipients).toBeGreaterThan(0);
    await f.mine();
    releaseConfirm();

    const fundingRows = [
      "done Recording your community",
      "done Waiting for the network to confirm",
      "now Topping up network fees",
    ];
    await expect.poll(() => rows(), { timeout: 15_000 }).toEqual(fundingRows);
    await topupEntered;
    expect(await page.locator('section[aria-busy="true"] ol [data-wait-elapsed]').count()).toBe(0);
    // Elapsed timer must reset when progress.current advances within the same wait kind.
    const fundingStart = await readElapsed(page);
    expect(fundingStart).toBeLessThan(15);

    const requestsBeforeFundingTick = web2Requests;
    await context.clock.fastForward(12_000);
    await expect.poll(() => readElapsed(page)).toBeGreaterThanOrEqual(fundingStart + 12);
    expect(await rows()).toEqual(fundingRows);
    expect(web2Requests).toBe(requestsBeforeFundingTick);

    releaseTopup();
    await expect.poll(() => f.broadcasts(), { timeout: 15_000 }).toBe(broadcastsBeforeFunding + recipients);
    await f.mine();
    await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15_000 });

    // 3. Plain wait: activating (no <ol> steps).
    restartPlan = {
      planId: plan.planId,
      planDigest: plan.planDigest,
      installationId: plan.installationId,
    };
    const { publishing } = await f.send("publishing-prepare", {
      ownerWallet: f.prepareInput.controller,
      rolesReviewed: true,
    });
    await f.send("publishing-authorize", {
      signature: await f.sign(publishing!.typedData),
      requestDigest: publishing!.requestDigest,
      reviewed: true,
    });
    await f.send("publishing-attach", {}).catch(() => {
      // First restart intentionally fails so reload enters the activating wait.
    });
    const afterAttach = await f.state();
    expect([afterAttach.publishing?.grantAttached, afterAttach.publishing?.activationPending]).toEqual([true, true]);

    await page.reload();
    await expect(heading("Turning on publishing")).toBeVisible({ timeout: 15_000 });
    await restartEntered;
    expect(await page.locator('section[aria-busy="true"] ol').count()).toBe(0);
    const activatingStart = await readElapsed(page);
    expect(activatingStart).toBeLessThan(15);
    await checkWaitLayout(page, "wait-activating");

    const requestsBeforeActivatingTick = web2Requests;
    await context.clock.fastForward(30_000);
    await expect.poll(() => readElapsed(page)).toBeGreaterThanOrEqual(activatingStart + 30);
    expect(web2Requests).toBe(requestsBeforeActivatingTick);

    releaseRestart();
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("[data-wait-elapsed]")).toHaveCount(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
