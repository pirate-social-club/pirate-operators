import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindWizardBrowser } from "../../../harness/wizard-driver-browser.ts";
import { runWizardDriverFlow } from "../../../harness/wizard-driver-flow.ts";
import type { DriverEvent } from "../../../harness/wizard-driver-protocol.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;

async function preparePreConnect(context: BrowserContext, f: Fixture, verifyRouting = false) {
  if (verifyRouting) {
    const selected = await f.send("dns-select", { name: f.communityName, hostname: f.communityHostname });
    const challenge = selected.dns!.challenge!;
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    f.dnsAnswers.a.set(f.communityHostname, ["203.0.113.10"]);
    expect((await f.send("dns-check", {})).dns?.routing).toBe("answers");
  }
  f.filebase.accepted.set("fb-key", 3);
  await f.send("storage-save", { token: "fb-key", requestId: "b".repeat(32), baseGeneration: null });
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
}

async function installSigningOrigin(
  context: BrowserContext,
  signingOrigin: string,
  f: Fixture,
  mode: () => "fail-503" | "ready",
  connectGate?: Promise<void>,
  onConnectStart?: () => void,
) {
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  await context.exposeBinding("signingFixtureConnect", async () => {
    onConnectStart?.();
    if (connectGate) await connectGate;
    return { status: "connected", network: "testnet", address: f.prepareInput.controller };
  });
  await context.route(signingOrigin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (mode() === "fail-503") {
      await route.fulfill({
        status: 503,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><title>Error</title><main><h1>503 Service Unavailable</h1></main>",
      });
      return;
    }
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) {
      await route.fulfill({ status: 404 });
      return;
    }
    await route.fulfill({
      status: 200,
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
        "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "permissions-policy": 'publickey-credentials-get=(self "https://account.megaeth.com"), publickey-credentials-create=(self "https://account.megaeth.com")',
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
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>account,connect:()=>window.signingFixtureConnect(),
          signData:()=>new Promise(()=>{})
        }});
        const remote=await connection.promise; await remote.ready();
      </script>`,
    });
  });
}

test("missing signingOrigin shows plain unavailable message with neither Connect wallet nor Try again (screen 09a)", async ({
  page,
  context,
}) => {
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    signingOrigin: "",
    preVerifyDns: true,
    preVerifySpeech: true,
  });
  try {
    await preparePreConnect(context, f);
    const posts: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().startsWith(f.origin + "/api/web2/")) {
        posts.push(new URL(req.url()).pathname.split("/").pop()!);
      }
    });
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(page.getByRole("heading", { level: 1, name: "Connect your wallet" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveText("Signing window is unavailable.");
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
    expect(posts).not.toContain("signing-preflight");
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("in-flight preflight blocks Connect wallet, failed preflight surfaces Try again, and retry unlocks Connect wallet (screen 09b)", async ({
  page,
  context,
}) => {
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  let allowPreflight = false;
  let preflightCalls = 0;
  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    startedFirst = resolve;
  });
  const f = await hostedWizardFixture({
    signingOrigin,
    preVerifyDns: true,
    preVerifySpeech: true,
    checkSigningOrigin: async () => {
      preflightCalls++;
      if (preflightCalls === 1) {
        startedFirst();
        await firstInFlight;
      }
      if (!allowPreflight) throw new Error("signing_unavailable");
    },
  });
  try {
    await preparePreConnect(context, f);
    const popups: Page[] = [];
    page.on("popup", (popup) => popups.push(popup));
    await page.goto(f.origin + "/?setup=linux-web2");
    await firstStarted;
    await expect(page.getByRole("heading", { level: 1, name: "Connect your wallet" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toHaveCount(0);
    expect(popups.length).toBe(0);

    releaseFirst();
    await expect(page.getByRole("alert")).toHaveText("Signing window is unavailable. Try again.");
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeEnabled();
    expect(preflightCalls).toBe(1);
    expect(popups.length).toBe(0);

    allowPreflight = true;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(preflightCalls).toBe(2);
    expect(popups.length).toBe(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("opener closes unready failed popup on readiness deadline, shows plain unavailable, and succeeds on real retry (screen 10)", async ({
  page,
  context,
}) => {
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  let mode: "fail-503" | "ready" = "fail-503";
  const f = await hostedWizardFixture({
    signingOrigin,
    preVerifyDns: true,
    preVerifySpeech: true,
    checkSigningOrigin: async () => {},
  });
  try {
    await preparePreConnect(context, f);
    await page.clock.install();
    await installSigningOrigin(context, signingOrigin, f, () => mode);
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toBeEnabled();

    const failedPopupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
    const failedPopup = await failedPopupPromise;
    await expect(failedPopup.getByText("503 Service Unavailable")).toBeVisible();
    expect(failedPopup.isClosed()).toBe(false);

    // Advance past the 10s readiness deadline: unready popup is closed (no orphan at 11s),
    // opener surfaces plain unavailable and enables retry.
    await page.clock.runFor(10_500);
    await expect(page.getByRole("alert")).toHaveText("Signing window is unavailable. Try again.");
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toBeEnabled();
    await expect.poll(() => failedPopup.isClosed()).toBe(true);

    // Recover signing origin and verify a real retry completes wallet connection and moves to Approval 1.
    mode = "ready";
    await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Register your community" })).toBeVisible();
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("supervised fresh re-entry on Connect your wallet recovers after pre-setup mount block and opens popup", async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  let preflightCalls = 0;
  let blockedPreflights = 0;
  let succeededPreflights = 0;
  const f = await hostedWizardFixture({
    contractController: true,
    signingOrigin,
    preVerifyDns: false,
    preVerifySpeech: true,
    checkSigningOrigin: async () => {
      preflightCalls++;
    },
  });
  try {
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    await preparePreConnect(context, f, true);
    await installSigningOrigin(context, signingOrigin, f, () => "ready", connectGate);
    await page.route(f.origin + "/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<form action="/pair" method="post"><input name="code"><button>Connect</button></form>',
      }),
    );
    await page.route(f.origin + "/pair", (route) =>
      route.fulfill({ status: 303, headers: { location: "/?setup=linux-web2" } }),
    );
    page.on("requestfailed", (req) => {
      if (req.method() === "POST" && req.url() === f.origin + "/api/web2/signing-preflight") {
        blockedPreflights++;
      }
    });
    page.on("response", (res) => {
      if (res.request().method() === "POST" && res.url() === f.origin + "/api/web2/signing-preflight" && res.ok()) {
        succeededPreflights++;
      }
    });

    const handoffDirectory = await mkdtemp(join(f.directory, "handoff-"));
    const events: DriverEvent[] = [];
    const browser = await bindWizardBrowser(f.origin, context);
    const result = await runWizardDriverFlow({
      origin: f.origin,
      input: {
        mode: "fresh",
        pairingCode: "fixture",
        communityName: f.communityName,
        domain: f.communityHostname,
        handoffDirectory,
      },
      browser,
      sound: false,
      pollIntervalMs: 50,
      stepTimeoutMs: 15_000,
      promptTimeoutMs: 3_000,
      emit(event) {
        events.push(event);
        if (event.event === "waiting" && event.gate === "connect_wallet") {
          releaseConnect();
        }
      },
      notify: async () => true,
    });

    expect(blockedPreflights).toBeGreaterThanOrEqual(1);
    expect(succeededPreflights).toBe(1);
    expect(preflightCalls).toBe(1);
    expect(events.some((e) => e.event === "waiting" && e.gate === "connect_wallet")).toBe(true);
    expect(events.some((e) => e.event === "progress" && e.step === "approve_register")).toBe(true);
    expect(events.some((e) => e.event === "waiting" && e.gate === "register_community")).toBe(true);
    expect(result.reason).toBe("prompt_timeout");
    const finalState = await f.state();
    expect(finalState.selection?.controller.toLowerCase()).toBe(f.prepareInput.controller.toLowerCase());
    expect(finalState.controllerAuthorized).toBe(false);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("supervised fresh re-entry on Connect your wallet ends blocked when checkSigningOrigin throws after remount", async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  let preflightCalls = 0;
  let blockedPreflights = 0;
  const popups: Page[] = [];
  const f = await hostedWizardFixture({
    contractController: true,
    signingOrigin,
    preVerifyDns: false,
    preVerifySpeech: true,
    checkSigningOrigin: async () => {
      preflightCalls++;
      throw new Error("signing_unavailable");
    },
  });
  try {
    await preparePreConnect(context, f, true);
    page.on("popup", (popup) => popups.push(popup));
    await page.route(f.origin + "/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<form action="/pair" method="post"><input name="code"><button>Connect</button></form>',
      }),
    );
    await page.route(f.origin + "/pair", (route) =>
      route.fulfill({ status: 303, headers: { location: "/?setup=linux-web2" } }),
    );
    page.on("requestfailed", (req) => {
      if (req.method() === "POST" && req.url() === f.origin + "/api/web2/signing-preflight") {
        blockedPreflights++;
      }
    });

    const handoffDirectory = await mkdtemp(join(f.directory, "handoff-"));
    const events: DriverEvent[] = [];
    const browser = await bindWizardBrowser(f.origin, context);
    const result = await runWizardDriverFlow({
      origin: f.origin,
      input: {
        mode: "fresh",
        pairingCode: "fixture",
        communityName: f.communityName,
        domain: f.communityHostname,
        handoffDirectory,
      },
      browser,
      sound: false,
      pollIntervalMs: 50,
      stepTimeoutMs: 15_000,
      promptTimeoutMs: 3_000,
      emit(event) {
        events.push(event);
      },
      notify: async () => true,
    });

    expect(blockedPreflights).toBeGreaterThanOrEqual(1);
    expect(preflightCalls).toBe(1);
    expect(result.exitCode).not.toBe(0);
    expect(result.reason).toBe("setup_stopped");
    expect(events.some((e) => e.event === "waiting")).toBe(false);
    expect(events.some((e) => e.event === "blocked" && e.reason === "setup_stopped")).toBe(true);
    expect(popups.length).toBe(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("built signing page waits past 30 minutes after request delivery and completes decision via real Penpal", async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({
    signingOrigin,
    preVerifyDns: true,
    preVerifySpeech: true,
    checkSigningOrigin: async () => {},
  });
  try {
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    await preparePreConnect(context, f);
    await context.clock.install();
    await installSigningOrigin(context, signingOrigin, f, () => "ready", connectGate, markConnectStarted);
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(page.getByRole("button", { name: "Connect wallet", exact: true })).toBeEnabled();

    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
    const popup = await popupPromise;
    await expect(popup.locator("#status")).toHaveText("Opening MOSS…");
    await expect(popup.locator("#cancel")).toBeEnabled();
    await connectStarted;

    // Advance both opener and built signing popup clocks past 30 minutes: no cutoff fires.
    await context.clock.fastForward(31 * 60_000);
    expect(popup.isClosed()).toBe(false);
    await expect(popup.locator("#status")).toHaveText("Opening MOSS…");
    await expect(popup.locator("#cancel")).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);

    // Complete operator decision via real Penpal path after the 31-minute wait.
    releaseConnect();
    await expect.poll(() => popup.isClosed()).toBe(true);
    await expect(page.getByRole("heading", { level: 1, name: "Register your community" })).toBeVisible();
    expect((await f.state()).selection?.controller.toLowerCase()).toBe(f.prepareInput.controller.toLowerCase());
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("separate built signing popup without request becomes unavailable at 10s", async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({
    signingOrigin,
    preVerifyDns: true,
    preVerifySpeech: true,
    checkSigningOrigin: async () => {},
  });
  try {
    await preparePreConnect(context, f);
    await context.clock.install();
    await installSigningOrigin(context, signingOrigin, f, () => "ready");
    await page.goto(f.origin + "/?setup=linux-web2");

    // Open built moss-signing.html directly and synchronize on its real ready postMessage
    // without replying with any pirate.web2-moss-window/1 request.
    const popupUrl = signingOrigin + "/operator-signing?openerOrigin=" + encodeURIComponent(f.origin);
    const popupPromise = page.waitForEvent("popup");
    const readyPromise = page.evaluate(
      ({ url, origin }) =>
        new Promise<void>((resolve) => {
          const onMessage = (event: MessageEvent) => {
            if (event.origin === origin && event.data?.protocol === "pirate.web2-moss-window/1" && event.data?.kind === "ready") {
              window.removeEventListener("message", onMessage);
              resolve();
            }
          };
          window.addEventListener("message", onMessage);
          window.open(url, "_blank", "popup,width=520,height=760");
        }),
      { url: popupUrl, origin: signingOrigin },
    );
    const popup = await popupPromise;
    await readyPromise;
    await expect(popup.locator("#status")).toHaveText("Opening MOSS…");
    await expect(popup.locator("#cancel")).toBeDisabled();

    // Still waiting just before the 10s handshake boundary.
    await context.clock.fastForward(9_500);
    await expect(popup.locator("#status")).toHaveText("Opening MOSS…");
    await expect(popup.locator("#cancel")).toBeDisabled();

    // Crossing 10s marks the unrequested popup unavailable.
    await context.clock.fastForward(500);
    await expect(popup.locator("#status")).toHaveText(
      "This signing window is unavailable. Return to the original paired Wizard and retry.",
    );
    await expect(popup.locator("#cancel")).toBeDisabled();
    await popup.close();
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
