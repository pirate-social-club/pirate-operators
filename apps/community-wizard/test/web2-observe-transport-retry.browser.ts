import { expect, test } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

test("aborted install-observe and register-host continue while reply lost after server acceptance stops mutation with one effect", async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  try {
    // Part 1: aborted install-observe continues polling and settles to running.
    const f1 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
    try {
      await f1.send("prepare", f1.prepareInput);
      const enrollment = await f1.send("resume-prepare", {});
      await f1.send("authorize", { signature: await f1.sign(enrollment.challenge) });
      const install = await f1.send("installation-prepare", {});
      f1.startSlowly(2);
      await f1.send("install", {
        planId: install.installPlan!.planId,
        planDigest: install.installPlan!.planDigest,
        approved: true,
        installationSignature: await f1.sign(install.installationChallenge),
      });

      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f1.origin }]);
      let abortedObserve = 0;
      let succeededObserve = 0;
      await page.route(f1.origin + "/api/web2/installation-observe", async (route) => {
        if (abortedObserve === 0) {
          abortedObserve++;
          await route.abort("failed");
          return;
        }
        await route.continue();
      });
      page.on("response", (res) => {
        if (res.request().method() === "POST" && res.url() === f1.origin + "/api/web2/installation-observe" && res.ok()) {
          succeededObserve++;
        }
      });

      await page.goto(f1.origin + "/?setup=linux-web2");
      await expect(page.getByRole("heading", { level: 1, name: "Installing your community" })).toBeVisible();
      await expect.poll(() => abortedObserve, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => succeededObserve, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
      await expect(page.getByRole("heading", { level: 1, name: "Setup stopped" })).toHaveCount(0);
      await expect.poll(async () => (await f1.state()).observation?.state, { timeout: 25_000 }).toBe("running");
    } finally {
      await f1.close();
    }

    // Part 2: aborted register-host observation continues polling until host is observed running.
    const pageReg = await context.newPage();
    const fReg = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
    try {
      await fReg.send("prepare", fReg.prepareInput);
      const enrollment = await fReg.send("resume-prepare", {});
      await fReg.send("authorize", { signature: await fReg.sign(enrollment.challenge) });
      const install = await fReg.send("installation-prepare", {});
      fReg.loseRedeemBeforeDelivery(1);
      try {
        await fReg.send("install", {
          planId: install.installPlan!.planId,
          planDigest: install.installPlan!.planDigest,
          approved: true,
          installationSignature: await fReg.sign(install.installationChallenge),
        });
      } catch {
        // Expected lost inline redeem before delivery.
      }
      const before = await fReg.state();
      expect(before.observation?.state).toBe("running");
      expect(before.registrationRetryRequired).toBe(true);
      expect(before.installationUnconfirmed).toBe(false);
      expect(fReg.redeemDeliveries()).toBe(0);
      const broadcastsBefore = fReg.broadcasts();
      fReg.reportInstallationUnavailable(true);
      await fReg.send("installation-observe", {});
      const marked = await fReg.state();
      expect([marked.observation?.state, marked.registrationRetryRequired]).toEqual(["unavailable", true]);

      fReg.reportInstallationUnavailable(false);
      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: fReg.origin }]);
      let abortedRegStatus = 0;
      let succeededRegStatus = 0;
      await pageReg.route(fReg.origin + "/api/web2/registration-status", async (route) => {
        if (abortedRegStatus === 0) {
          abortedRegStatus++;
          await route.abort("failed");
          return;
        }
        await route.continue();
      });
      pageReg.on("response", (res) => {
        if (res.request().method() === "POST" && res.url() === fReg.origin + "/api/web2/registration-status" && res.ok()) {
          succeededRegStatus++;
        }
      });

      await pageReg.goto(fReg.origin + "/?setup=linux-web2");
      await expect.poll(() => abortedRegStatus, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => succeededRegStatus, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
      await expect(pageReg.locator('[data-reason="Registration was not confirmed."]')).toBeVisible({ timeout: 20_000 });
      expect((await fReg.state()).observation?.state).toBe("running");
      expect(fReg.redeemDeliveries()).toBe(0);
      expect(fReg.broadcasts()).toBe(broadcastsBefore);
    } finally {
      await pageReg.close();
      await fReg.close();
    }

    // Part 3: mutation reply lost AFTER server acceptance stops immediately with exactly one server effect and zero retry.
    const pageMut = await context.newPage();
    const f2 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, signingOrigin: "https://signing.fixture.example" });
    try {
      await f2.send("prepare", f2.prepareInput);
      const enrollment = await f2.send("resume-prepare", {});
      await f2.send("authorize", { signature: await f2.sign(enrollment.challenge) });
      const install = await f2.send("installation-prepare", {});
      await f2.send("install", {
        planId: install.installPlan!.planId,
        planDigest: install.installPlan!.planDigest,
        approved: true,
        installationSignature: await f2.sign(install.installationChallenge),
      });
      await f2.send("reconcile", {});
      await f2.mine();
      await f2.send("reconcile", {});

      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f2.origin }]);
      let prepareAttempts = 0;
      await pageMut.route(f2.origin + "/api/web2/publishing-prepare", async (route) => {
        prepareAttempts++;
        // Deliver to server so it accepts and commits once, then lose the reply before the page sees it.
        const serverRes = await route.fetch();
        expect(serverRes.status()).toBe(200);
        await route.abort("failed");
      });

      await pageMut.goto(f2.origin + "/?setup=linux-web2");
      await expect(pageMut.getByRole("heading", { level: 1, name: "Turn on publishing" })).toBeVisible();
      await pageMut.getByRole("button", { name: "Approve", exact: true }).click();
      await expect(pageMut.getByRole("heading", { level: 1, name: "Setup stopped" })).toBeVisible();
      await expect(pageMut.locator('[data-reason="This step did not complete."]')).toBeVisible();
      await pageMut.waitForTimeout(4_000);
      expect(prepareAttempts).toBe(1);
      // Confirm server accepted the single mutation and zero duplicate retries occurred.
      expect((await f2.state()).publishing).not.toBeNull();
    } finally {
      await pageMut.close();
      await f2.close();
    }
  } finally {
    process.chdir(previous);
  }
});

test("aborted reader.read() after 200 headers continues install-observe and stops mutation after server acceptance", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  try {
    // Part 1: 1st installation-observe returns 200 headers then aborts reader.read() -> continues to running.
    const f1 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
    try {
      await f1.send("prepare", f1.prepareInput);
      const enrollment = await f1.send("resume-prepare", {});
      await f1.send("authorize", { signature: await f1.sign(enrollment.challenge) });
      const install = await f1.send("installation-prepare", {});
      f1.startSlowly(2);
      await f1.send("install", {
        planId: install.installPlan!.planId,
        planDigest: install.installPlan!.planDigest,
        approved: true,
        installationSignature: await f1.sign(install.installationChallenge),
      });

      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f1.origin }]);
      let succeededObserve = 0;
      page.on("response", (res) => {
        if (res.request().method() === "POST" && res.url() === f1.origin + "/api/web2/installation-observe" && res.ok()) {
          succeededObserve++;
        }
      });
      await page.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        let tripped = false;
        (window as unknown as { __readerAbortCount?: number }).__readerAbortCount = 0;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!tripped && url.endsWith("/api/web2/installation-observe")) {
            tripped = true;
            (window as unknown as { __readerAbortCount: number }).__readerAbortCount++;
            return new Response(
              new ReadableStream({
                pull(controller) {
                  controller.error(new TypeError("aborted after headers"));
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return origFetch(input, init);
        };
      });

      await page.goto(f1.origin + "/?setup=linux-web2");
      await expect(page.getByRole("heading", { level: 1, name: "Installing your community" })).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __readerAbortCount?: number }).__readerAbortCount), { timeout: 15_000 }).toBe(1);
      await expect.poll(() => succeededObserve, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
      await expect(page.getByRole("heading", { level: 1, name: "Setup stopped" })).toHaveCount(0);
      await expect.poll(async () => (await f1.state()).observation?.state, { timeout: 25_000 }).toBe("running");
    } finally {
      await f1.close();
    }

    // Part 2: publishing-prepare accepted by server (200), then reader.read() aborts -> stops with one server effect and zero retry.
    const page2 = await context.newPage();
    const f2 = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, signingOrigin: "https://signing.fixture.example" });
    try {
      await f2.send("prepare", f2.prepareInput);
      const enrollment = await f2.send("resume-prepare", {});
      await f2.send("authorize", { signature: await f2.sign(enrollment.challenge) });
      const install = await f2.send("installation-prepare", {});
      await f2.send("install", {
        planId: install.installPlan!.planId,
        planDigest: install.installPlan!.planDigest,
        approved: true,
        installationSignature: await f2.sign(install.installationChallenge),
      });
      await f2.send("reconcile", {});
      await f2.mine();
      await f2.send("reconcile", {});

      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f2.origin }]);
      await page2.addInitScript(() => {
        const origFetch = window.fetch.bind(window);
        const state = { attempts: 0, realStatus: 0, streamErrored: false };
        (window as unknown as { __prepareAbortState?: typeof state }).__prepareAbortState = state;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/api/web2/publishing-prepare")) {
            state.attempts++;
            // Forward to server first so mutation is accepted, then abort body stream after 200 headers.
            const real = await origFetch(input, init);
            state.realStatus = real.status;
            return new Response(
              new ReadableStream({
                pull(controller) {
                  state.streamErrored = true;
                  controller.error(new TypeError("aborted after headers"));
                },
              }),
              { status: real.status, headers: { "content-type": "application/json" } },
            );
          }
          return origFetch(input, init);
        };
      });

      await page2.goto(f2.origin + "/?setup=linux-web2");
      await expect(page2.getByRole("heading", { level: 1, name: "Turn on publishing" })).toBeVisible();
      await page2.getByRole("button", { name: "Approve", exact: true }).click();
      await expect(page2.getByRole("heading", { level: 1, name: "Setup stopped" })).toBeVisible();
      await expect(page2.locator('[data-reason="This step did not complete."]')).toBeVisible();
      await page2.waitForTimeout(4_000);
      expect(
        await page2.evaluate(() => (window as unknown as { __prepareAbortState?: { attempts: number; realStatus: number; streamErrored: boolean } }).__prepareAbortState),
      ).toEqual({ attempts: 1, realStatus: 200, streamErrored: true });
      expect((await f2.state()).publishing).not.toBeNull();
    } finally {
      await page2.close();
      await f2.close();
    }
  } finally {
    process.chdir(previous);
  }
});
