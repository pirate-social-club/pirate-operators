import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { skipTelegramStep } from "./telegram-step.ts";

// Off-host saved-install deadline recovery acceptance:
// Reproduces the generation-2 saved-install startup deadline (TimeoutError ->
// HTTP 503 web2_installation_start_timeout) followed by a healthy container
// without public ingress started yet:
// 1. Setup stopped surfaces the validated error code and hides the Telegram row.
// 2. Recoverable Try again finishes the exact same approved plan without
//    another wallet signature or on-chain transaction, and surfaces the
//    Telegram row only upon reaching live when Telegram is configured.
// 3. External completion while sitting on Setup stopped reconciles directly to
//    the live page via read-only state polling (no reload, no extra install,
//    no extra signature or transaction), and suppresses the Telegram row when
//    Telegram is not configured.

interface RecordedPost {
  action: string;
  status: number;
  body: Record<string, unknown> | null;
}

async function prepareGen2InstallApproval(
  page: Page,
  context: BrowserContext,
  telegram: boolean,
) {
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({
    publishing: true,
    signingOrigin,
    scriptedInstallation: true,
    telegram,
  });

  // Drive gen-1 through install, registration, and publishing, then retire
  // gen-1 and reselect so the browser enters Branch B -> gen-2 install.
  await f.send("prepare", f.prepareInput);
  let view = await f.send("resume-prepare", {});
  await f.send("authorize", { signature: await f.sign(view.challenge) });
  view = await f.send("installation-prepare", {});
  const gen1Plan = view.installPlan!;
  expect(gen1Plan).toBeTruthy();
  await f.send("install", {
    planId: gen1Plan.planId,
    planDigest: gen1Plan.planDigest,
    approved: true,
    installationSignature: await f.sign(view.installationChallenge),
  });
  await f.mine();
  await f.send("reconcile", {});
  view = await f.send("publishing-prepare", {
    ownerWallet: f.prepareInput.controller,
    rolesReviewed: true,
  });
  await f.send("publishing-authorize", {
    signature: await f.sign(view.publishing!.typedData),
    requestDigest: view.publishing!.requestDigest,
    reviewed: true,
  });
  await f.send("publishing-attach", {});
  const broadcastsAfterGen1 = f.broadcasts();

  // Retire the fixture while stopped. A running Wizard must refuse
  // reselection if its settled signing records disappear underneath it.
  await f.restart(async () => {
    f.retireScriptedInstallation();
    for (const file of [
      "web2-signing-sidecar.json",
      "web2-signing-selection.json",
      "web2-signing-accepted.json",
      "web2-signing-initialized.json",
    ]) {
      await rm(join(f.directory, file), { force: true });
    }
  });
  view = await f.send("installation-reselect", {
    planId: gen1Plan.planId,
    planDigest: gen1Plan.planDigest,
  });
  expect(view.installPlan).toBeNull();
  expect(view.observation).toBeNull();
  await f.restart();

  await context.addCookies([
    { name: "wizard_fixture", value: "paired", url: f.origin },
  ]);
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  const signedTypes: string[] = [];
  await context.exposeBinding("wizardFixtureAccount", () => ({
    status: "connected",
    network: "testnet",
    address: f.prepareInput.controller,
  }));
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    const data = typed as { primaryType: string };
    signedTypes.push(data.primaryType);
    return { status: "success", signature: await f.sign(typed) };
  });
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
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
      </script>`,
    });
  });

  const posts: RecordedPost[] = [];
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (!url.pathname.startsWith("/api/web2/") || res.request().method() !== "POST") return;
    const rawBody = res.request().postData();
    let parsedBody: Record<string, unknown> | null = null;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        parsedBody = null;
      }
    }
    posts.push({
      action: url.pathname.slice("/api/web2/".length),
      status: res.status(),
      body: parsedBody,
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

  // Fresh Approval 3 (Turn on publishing), then gen-2 Approval 2 (Install).
  await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Review limits" }).click();
  await initiateWindow("Approve");
  await expect(heading("Install on this server")).toBeVisible({ timeout: 15_000 });
  const preparedGen2 = await f.state();
  const gen2Plan = preparedGen2.installPlan!;
  expect(gen2Plan.binding.generation).toBe(gen1Plan.binding.generation + 1);
  return { f, gen2Plan, broadcastsAfterGen1, signedTypes, posts, heading, initiateWindow };
}

async function prepareGen2SavedInstallDeadline(
  page: Page,
  context: BrowserContext,
  options: { telegram: boolean; timeoutShape?: "abort-timeout" | "timeout" },
) {
  const approval = await prepareGen2InstallApproval(page, context, options.telegram);
  const { f, broadcastsAfterGen1, signedTypes, posts, heading, initiateWindow } = approval;
  // Trigger the saved-install startup deadline (AbortError/ABORT_ERR caused by
  // TimeoutError, or direct TimeoutError -> HTTP 503 web2_installation_start_timeout)
  // leaving status unavailable before public ingress starts.
  f.timeoutNextApply(options.timeoutShape ?? "abort-timeout");
  const appliesBeforeGen2 = f.applies();
  // Capture the first install reply before delivering it. Waiting for the
  // stopped screen does not ensure Chromium still retains its response body.
  let installReply: unknown;
  await page.route("**/api/web2/install", async (route) => {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    installReply = await response.json();
    await route.fulfill({ response });
  }, { times: 1 });
  await initiateWindow("Approve");

  await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByText("Your progress is saved.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('[data-error-code="web2_installation_start_timeout"]'),
  ).toBeVisible();
  await expect(
    page.getByText("Your community didn’t answer in time. Wait a moment, then try again.", { exact: true }),
  ).toBeVisible();
  // The code marks the page but is not printed on it.
  await expect(page.getByText(/web2_installation_start_timeout/)).toHaveCount(0);
  // Stopped copy stays terse: long runner prose must not be printed on the page.
  await expect(
    page.getByText(/did not answer before the startup wait expired/),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Add Telegram", exact: true }),
  ).toHaveCount(0);

  const stoppedState = await f.state();
  expect(stoppedState.installationApproved).toBe(true);
  expect(stoppedState.installationUnconfirmed).toBe(true);
  expect(f.applies()).toBe(appliesBeforeGen2 + 1);
  expect(f.broadcasts()).toBe(broadcastsAfterGen1);
  expect(signedTypes).toEqual([
    "OwnerPublishingAuthorization",
    "InstallationPlan",
  ]);
  const firstInstallPost = posts.find((p) => p.action === "install");
  expect(firstInstallPost?.status).toBe(503);
  expect(installReply).toMatchObject({
    code: "web2_installation_start_timeout",
  });

  return {
    ...approval,
    appliesAfterDeadline: f.applies(),
  };
}

test("saved-install deadline shows error code, finishes the same approved plan on Try again without another signature or transaction, and shows Telegram only once live", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const ctx = await prepareGen2SavedInstallDeadline(page, context, {
    telegram: true,
  });
  try {
    // Recoverable case: container is now healthy and ready for ingress, so
    // clicking Try again directly (without reloading or re-signing) observes
    // once, re-sends the exact same approved plan without installationSignature,
    // and reaches the Telegram step, then Your community is live with Add
    // Telegram visible.
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await skipTelegramStep(page);
    await expect(ctx.heading("Your community is live")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("button", { name: "Add Telegram", exact: true }),
    ).toBeVisible();

    const liveState = await ctx.f.state();
    expect(liveState.observation?.state).toBe("running");
    expect(liveState.installationUnconfirmed).toBe(false);
    expect(liveState.installPlan?.planId).toBe(ctx.gen2Plan.planId);
    expect(liveState.installPlan?.planDigest).toBe(ctx.gen2Plan.planDigest);
    expect(ctx.f.applies()).toBe(ctx.appliesAfterDeadline + 1);
    expect(ctx.f.broadcasts()).toBe(ctx.broadcastsAfterGen1);
    expect(ctx.signedTypes).toEqual([
      "OwnerPublishingAuthorization",
      "InstallationPlan",
    ]);

    const installPosts = ctx.posts.filter((p) => p.action === "install");
    expect(installPosts).toHaveLength(2);
    expect(installPosts[1]?.status).toBe(200);
    expect(installPosts[1]?.body?.planId).toBe(ctx.gen2Plan.planId);
    expect(installPosts[1]?.body?.planDigest).toBe(ctx.gen2Plan.planDigest);
    expect(installPosts[1]?.body?.approved).toBe(true);
    expect(installPosts[1]?.body?.installationSignature).toBeUndefined();
  } finally {
    await ctx.f.close();
    process.chdir(previous);
  }
});

test("saved-install stopped screen reconciles external completion to live automatically via state polling and shows Telegram once live", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));

  const withTelegram = await prepareGen2SavedInstallDeadline(page, context, {
    telegram: true,
  });
  try {
    await withTelegram.f.send("install", {
      planId: withTelegram.gen2Plan.planId,
      planDigest: withTelegram.gen2Plan.planDigest,
      approved: true,
    });
    await skipTelegramStep(page);
    await expect(withTelegram.heading("Your community is live")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("button", { name: "Add Telegram", exact: true }),
    ).toBeVisible();
    expect(withTelegram.posts.filter((p) => p.action === "install")).toHaveLength(1);
    expect(withTelegram.f.applies()).toBe(withTelegram.appliesAfterDeadline + 1);
    expect(withTelegram.f.broadcasts()).toBe(withTelegram.broadcastsAfterGen1);
    expect(withTelegram.signedTypes).toEqual([
      "OwnerPublishingAuthorization",
      "InstallationPlan",
    ]);
  } finally {
    await withTelegram.f.close();
    process.chdir(previous);
  }
});

test("saved-install stopped screen reconciles external completion to live and omits Telegram row when Telegram is not configured", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));

  const withoutTelegram = await prepareGen2SavedInstallDeadline(page, context, {
    telegram: false,
    timeoutShape: "timeout",
  });
  try {
    await withoutTelegram.f.send("install", {
      planId: withoutTelegram.gen2Plan.planId,
      planDigest: withoutTelegram.gen2Plan.planDigest,
      approved: true,
    });
    await expect(
      withoutTelegram.heading("Your community is live"),
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByRole("button", {
        name: "Add Telegram",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(
      withoutTelegram.posts.filter((p) => p.action === "install"),
    ).toHaveLength(1);
    expect(withoutTelegram.f.broadcasts()).toBe(
      withoutTelegram.broadcastsAfterGen1,
    );
    expect(withoutTelegram.signedTypes).toEqual([
      "OwnerPublishingAuthorization",
      "InstallationPlan",
    ]);
  } finally {
    await withoutTelegram.f.close();
    process.chdir(previous);
  }
});

test("the pairing proxy's 403 ends a stopped saved-install session and cancels state polling", async ({ page, context }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const { f, heading, posts, signedTypes } = await prepareGen2SavedInstallDeadline(page, context, { telegram: false });
  try {
    const postsAtStop = posts.length;
    let deniedPolls = 0;
    await page.route("**/api/web2/state", (route) => {
      deniedPolls++;
      return route.fulfill({ status: 403, json: { error: "operator_authorization_required" } });
    });
    await expect(heading("Setup session ended")).toBeVisible({ timeout: 5_000 });
    await page.clock.fastForward(6_000);
    expect(deniedPolls).toBe(1);
    expect(posts).toHaveLength(postsAtStop);
    expect(signedTypes).toEqual(["OwnerPublishingAuthorization", "InstallationPlan"]);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a publishing action's coded 403 shows its error while the pairing stays active", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, grantWindowSeconds: -1 });
  try {
    await f.send("prepare", f.prepareInput);
    const enrollment = await f.send("resume-prepare", {});
    await f.send("authorize", { signature: await f.sign(enrollment.challenge) });
    const install = await f.send("installation-prepare", {});
    await f.send("install", {
      planId: install.installPlan!.planId,
      planDigest: install.installPlan!.planDigest,
      approved: true,
      installationSignature: await f.sign(install.installationChallenge),
    });
    await f.mine();
    await f.send("reconcile", {});

    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(page.getByRole("heading", { name: "Turn on publishing" })).toBeVisible();

    const code = "owner_grant_outside_window";
    const denial = page.waitForResponse((response) => response.url().endsWith("/api/web2/publishing-prepare"));
    const stateRead = page.waitForResponse((response) => response.url().endsWith("/api/web2/state") &&
      response.request().method() === "GET" && response.ok(), { timeout: 5_000 });
    await page.getByRole("button", { name: "Review limits", exact: true }).click();
    const [reply] = await Promise.all([
      denial,
      stateRead,
      expect(page.getByRole("heading", { name: "Setup stopped" })).toBeVisible(),
    ]);
    expect(reply.status()).toBe(403);
    await expect(page.locator(`[data-error-code="${code}"]`)).toBeVisible();
    await expect(page.getByText(
      "Publishing limits expired. Update the host publishing grant to continue.",
      { exact: true },
    )).toBeVisible();
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a lost install approval reply recovers a slow start with one signature and one apply", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const { f, gen2Plan, heading, signedTypes, broadcastsAfterGen1, initiateWindow } =
    await prepareGen2InstallApproval(page, context, false);
  try {
    const applies = f.applies();
    let installRequests = 0;
    let manifestRequests = 0;
    context.on("request", (request) => {
      if (request.url().endsWith("/api/web2/install")) installRequests++;
      if (request.url().endsWith("/operator-signing/manifest.json")) manifestRequests++;
    });
    f.startSlowly(3);
    const lostApproval = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/api/web2/install"));
    await page.route("**/api/web2/install", async (route) => {
      const saved = await route.fetch();
      expect(saved.status()).toBe(200);
      await route.abort("failed");
    }, { times: 1 });
    await initiateWindow("Approve");
    await lostApproval;
    await expect(heading("Setup stopped")).toBeVisible();
    expect((await f.state()).installationApproved).toBe(true);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(heading("Installing your community")).toBeVisible();
    await expect(page.getByText("Starting it", { exact: true })).toBeVisible();
    await expect(heading("Your community is live")).toBeVisible({ timeout: 25_000 });
    expect((await f.state()).installPlan?.planDigest).toBe(gen2Plan.planDigest);
    expect(f.applies()).toBe(applies + 1);
    expect(f.broadcasts()).toBe(broadcastsAfterGen1);
    expect(signedTypes).toEqual(["OwnerPublishingAuthorization", "InstallationPlan"]);
    expect(installRequests).toBe(1);
    expect(manifestRequests).toBe(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a lost storage save still reconciles its original request when install finishes elsewhere", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const { f, gen2Plan, heading, signedTypes } = await prepareGen2InstallApproval(page, context, false);
  try {
    const install = await f.state();
    const installSignature = await f.sign(install.installationChallenge);
    const requestIds: unknown[] = [];
    page.on("request", (request) => {
      if (/\/api\/web2\/storage-(save|reconcile)$/.test(request.url()))
        requestIds.push(request.postDataJSON().requestId);
    });
    await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: "Storage", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    f.filebase.accepted.set("fixture-storage-replacement", 4);
    const checks = () => f.filebase.calls.filter(({ path }) => path.includes("/pin/ls")).length;
    const checksBefore = checks();
    await page.route("**/api/web2/storage-save", async (route) => {
      expect((await route.fetch()).status()).toBe(200);
      await f.send("install", {
        planId: gen2Plan.planId,
        planDigest: gen2Plan.planDigest,
        approved: true,
        installationSignature: installSignature,
      });
      await route.abort("failed");
    }, { times: 1 });
    await page.route("**/api/web2/storage-reconcile", (route) => route.abort("failed"), { times: 1 });
    // Hold the state refresh after the lost reply. The operator must not be
    // offered a retry before the original request has even been reconciled.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const refreshing = page.waitForRequest("**/api/web2/state");
    await page.route("**/api/web2/state", async (route) => {
      await gate;
      await route.continue();
    }, { times: 1 });
    await page.getByLabel("Filebase key").fill("fixture-storage-replacement");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    try {
      await refreshing;
      await expect(heading("Connect storage")).toBeVisible();
      await expect(heading("Setup stopped")).toHaveCount(0);
    } finally {
      release();
    }
    await expect(heading("Setup stopped")).toBeVisible();
    expect(requestIds).toHaveLength(2);
    expect(requestIds[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(requestIds[1]).toBe(requestIds[0]);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(heading("Your community is live")).toBeVisible();
    expect(requestIds).toEqual(Array(3).fill(requestIds[0]));
    expect((await f.state()).mediaStorage?.pinCount).toBe(4);
    expect(checks()).toBe(checksBefore + 1);
    expect(signedTypes).toEqual(["OwnerPublishingAuthorization"]);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("an unconfirmed install completing elsewhere leaves failed storage reconciliation stopped until retry", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const { f, gen2Plan, heading } = await prepareGen2InstallApproval(page, context, false);
  try {
    const install = await f.state();
    const approvedPlan = { planId: gen2Plan.planId, planDigest: gen2Plan.planDigest, approved: true };
    const installSignature = await f.sign(install.installationChallenge);
    const storageRequests: { action: string; requestId: string }[] = [];
    let installRequests = 0;
    let stateReads = 0;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (!path.startsWith("/api/web2/")) return;
      const action = path.slice("/api/web2/".length);
      if (action === "state") stateReads++;
      if (action === "install" || action === "installation-observe") installRequests++;
      if (action === "storage-save" || action === "storage-reconcile")
        storageRequests.push({ action, requestId: request.postDataJSON().requestId });
    });

    await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: "Storage", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    f.filebase.accepted.set("fixture-storage-replacement", 4);
    await page.route("**/api/web2/storage-save", async (route) => {
      expect((await route.fetch()).status()).toBe(200);
      await route.abort("failed");
    }, { times: 1 });
    let stoppedView: unknown;
    await page.route("**/api/web2/storage-reconcile", async (route) => {
      f.timeoutNextApply();
      const timeout = await f.post("install", { ...approvedPlan, installationSignature: installSignature });
      expect(timeout.status).toBe(503);
      expect(timeout.body.code).toBe("web2_installation_start_timeout");
      // Observe only the browser refresh caused by the lost reconciliation.
      // Read its real body once, before forwarding it unchanged to the page.
      await page.route("**/api/web2/state", async (refresh) => {
        const response = await refresh.fetch();
        expect(response.status()).toBe(200);
        stoppedView = (await response.json()).view;
        await refresh.fulfill({ response });
      }, { times: 1 });
      await route.abort("failed");
    }, { times: 1 });
    await page.getByLabel("Filebase key").fill("fixture-storage-replacement");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 10_000 });
    expect(stoppedView).toMatchObject({ installationUnconfirmed: true, installationApproved: true });
    const requestId = storageRequests[0]?.requestId;
    expect(requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(storageRequests).toEqual([
      { action: "storage-save", requestId },
      { action: "storage-reconcile", requestId },
    ]);

    const readsAtStop = stateReads;
    await f.send("install", approvedPlan);
    expect((await f.state()).observation?.state).toBe("running");
    await page.waitForTimeout(3_200);
    await expect(heading("Setup stopped")).toBeVisible();
    expect(stateReads).toBe(readsAtStop);

    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(heading("Your community is live")).toBeVisible();
    expect(storageRequests).toEqual([
      { action: "storage-save", requestId },
      { action: "storage-reconcile", requestId },
      { action: "storage-reconcile", requestId },
    ]);
    expect(installRequests).toBe(0);
    expect((await f.state()).mediaStorage?.pinCount).toBe(4);
  } finally {
    try {
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      try {
        await f.close();
      } finally {
        process.chdir(previous);
      }
    }
  }
});

test("failed registration-status read then Try again sends no redeem", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    // Reach registrationRetryRequired=true with the host already running and
    // zero registrations sent (redeem lost before delivery).
    await f.send("prepare", f.prepareInput);
    let view = await f.send("resume-prepare", {});
    await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    f.loseRedeemBeforeDelivery(1);
    try {
      await f.send("install", {
        planId: plan.planId,
        planDigest: plan.planDigest,
        approved: true,
        installationSignature: await f.sign(view.installationChallenge),
      });
    } catch {
      // Expected lost redeem request before delivery.
    }
    const before = await f.state();
    expect(before.observation?.state).toBe("running");
    expect(before.registrationRetryRequired).toBe(true);
    expect(before.installationUnconfirmed).toBe(false);
    expect(f.redeemDeliveries()).toBe(0);
    const broadcastsBefore = f.broadcasts();

    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    const posts: string[] = [];
    let stateGets = 0;
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.pathname === "/api/web2/state" && req.method() === "GET") {
        stateGets += 1;
      }
      if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
        posts.push(url.pathname.slice("/api/web2/".length));
      }
    });

    // The read-only status check fails until the page gives up after a minute
    // and lands on Setup stopped.
    let failStatus = true, failedReads = 0;
    await page.route("**/api/web2/registration-status", async (route) => {
      if (failStatus) {
        failedReads++;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            code: "hosted_status_unavailable",
            error: "Registration status is temporarily unavailable.",
          }),
        });
        return;
      }
      await route.continue();
    });

    const heading = (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true });
    await context.clock.install();
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect.poll(() => failedReads, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    await expect(heading("Registering your community")).toBeVisible();
    await context.clock.setSystemTime((await page.evaluate(() => Date.now())) + 61_000);
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
    failStatus = false;
    await expect(
      page.locator('[data-error-code="hosted_status_unavailable"]'),
    ).toBeVisible();
    expect(posts.filter((a) => a === "redeem")).toHaveLength(0);
    expect(f.redeemDeliveries()).toBe(0);

    // A non-install stopped screen must stay completely quiet (zero background
    // GET /api/web2/state polls or POST retries across more than two 1.5s intervals).
    const stateGetsAtStop = stateGets;
    const postCountAtStop = posts.length;
    await page.waitForTimeout(3_500);
    expect(stateGets).toBe(stateGetsAtStop);
    expect(posts.length).toBe(postCountAtStop);

    // Clicking Try again after a failed registration-status read must re-read
    // status only and MUST NOT send redeem.
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(page.locator("[data-reason]")).toHaveAttribute(
      "data-reason",
      "Registration was not confirmed.",
      { timeout: 15_000 },
    );
    expect(posts.filter((a) => a === "registration-status").length).toBeGreaterThanOrEqual(2);
    expect(posts.filter((a) => a === "redeem")).toHaveLength(0);
    expect(f.redeemDeliveries()).toBe(0);
    expect(f.broadcasts()).toBe(broadcastsBefore);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a recorded registration is found after two failed status reads and nothing is sent again", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await f.send("prepare", f.prepareInput);
    let view = await f.send("resume-prepare", {});
    await f.send("authorize", { signature: await f.sign(view.challenge) });
    view = await f.send("installation-prepare", {});
    const plan = view.installPlan!;
    // The registrar records and sends the registration. Only its reply is lost.
    f.dropRedeemReply();
    await f.send("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(view.installationChallenge),
    }).catch(() => undefined);
    const before = await f.state();
    expect(before.registrationRetryRequired).toBe(true);
    expect(before.enrollment?.operations ?? []).toHaveLength(0);
    expect(f.redeemDeliveries()).toBe(1);
    const broadcasts = f.broadcasts();
    expect(broadcasts).toBe(1);

    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    const posts: string[] = [];
    page.on("request", (req) => {
      const { pathname } = new URL(req.url());
      if (pathname.startsWith("/api/web2/") && req.method() === "POST")
        posts.push(pathname.slice("/api/web2/".length));
    });
    let failures = 0;
    await page.route("**/api/web2/registration-status", async (route) => {
      if (failures === 2) return route.continue();
      failures++;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          code: "hosted_status_unavailable",
          error: "Registration status is temporarily unavailable.",
        }),
      });
    });
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect
      .poll(async () => (await f.state()).enrollment?.operations.some((op) => op.kind === "registration") ?? false, { timeout: 30_000 })
      .toBe(true);
    expect(failures).toBe(2);
    expect(posts.slice(0, 3)).toEqual(["registration-status", "registration-status", "registration-status"]);
    await expect(page.getByRole("heading", { level: 1, name: "Setup stopped", exact: true })).toHaveCount(0);
    expect(posts.filter((action) => ["redeem", "install"].includes(action))).toHaveLength(0);
    expect(f.redeemDeliveries()).toBe(1);
    expect(f.broadcasts()).toBe(broadcasts);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
