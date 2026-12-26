import { test, expect, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { DNS_TYPE_CODES } from "../../../packages/community-names/hns-regtest-dns.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { createWizardServer } from "../server/http.ts";
import { handshakeRecords, type Web2HandshakeView } from "../server/web2-handshake-records.ts";
import { startWireDnsFixture } from "./handshake-dns-fixture.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { liveView, openSettings, settingsRow } from "./web2-live.ts";

const SPKI = "4d".repeat(32);
const NAME = handshakeRecords({ hnsHostname: "club.hns-test", allowedSpkiSha256: [SPKI] }, "203.0.113.10");
const NOT_RUNNING = "Not running";
/** Only a check from outside this server could say any of these. */
const CLAIMS = /verified|online|connected|live at club/i;

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });

test("Setup shows the community app's typeface from its own server", async ({ page }) => {
  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    { web2: { snapshot: () => liveView() } as never, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server address unavailable");
    const origin = `http://127.0.0.1:${address.port}`;
    const fonts: string[] = [];
    page.on("request", (request) => { if (request.resourceType() === "font") fonts.push(request.url()); });
    await page.goto(`${origin}/?setup=linux-web2`);
    const title = heading(page, "Your community is live");
    await expect(title).toBeVisible();
    expect(await title.evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(/^"?Inter"?,/);
    // The page names the font first; only a loaded face proves that it is shown.
    await expect.poll(() => page.evaluate(() =>
      [...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family.replaceAll('"', "")),
    )).toEqual(["Inter"]);
    const distDir = fileURLToPath(new URL("../dist", import.meta.url));
    const assetsDir = join(distDir, "assets");
    const assetNames = await readdir(assetsDir);
    // Keep images (the kit brand mark) inlined, and never swallow WOFF2 subsets into CSS.
    expect(assetNames.filter((name) => name.endsWith(".png"))).toEqual([]);
    for (const cssName of assetNames.filter((name) => name.endsWith(".css"))) {
      const css = await readFile(join(assetsDir, cssName), "utf8");
      expect(css).not.toContain("data:font/woff2");
      expect(css).not.toContain("font/woff2;base64");
    }
    const brandMark = page.locator("header img").first();
    expect(await brandMark.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(await brandMark.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

    // One download: this page needs nothing from the Latin-Extended or full files.
    expect(fonts).toHaveLength(1);
    expect(new URL(fonts[0]).origin).toBe(origin);
    const response = await fetch(fonts[0]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("font/woff2");
    const source = await readFile(new URL("../../web/src/styles/fonts/InterVariable-core.woff2", import.meta.url));
    expect(source.byteLength).toBeLessThan(65536);
    expect(Buffer.from(await response.arrayBuffer()).equals(source)).toBe(true);
  } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  }
});

test("Status gives both Handshake records to copy and only the server's own redirect state", async ({ page, context }) => {
  let handshake: Web2HandshakeView | null = { ...NAME, redirectRunning: true };
  const actions: string[] = [];
  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    {
      web2: {
        snapshot: () => liveView({ handshake }),
        async send(action: string) {
          actions.push(action);
          throw new Error("the Handshake pages must not send an action");
        },
      } as never,
      authorizeWeb2: async () => {},
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await page.goto(`${origin}/?setup=linux-web2`);
    await openSettings(page);
    const row = settingsRow(page, "club.hns-test");
    await expect(row).toContainText("Handshake");
    await expect(row).not.toContainText(NOT_RUNNING);
    await expect(row).not.toContainText(CLAIMS);

    await row.click();
    await expect(heading(page, "Handshake records")).toBeVisible();
    for (const [type, at, value] of [
      ["A", "club.hns-test", "203.0.113.10"],
      ["TLSA", "_443._tcp.club.hns-test", `3 1 1 ${SPKI}`],
    ] as const) {
      // Exact, because "TLSA record" also contains "A record".
      const card = page.getByRole("region", { name: `${type} record`, exact: true });
      for (const [label, expected] of [["name", at], ["value", value]] as const) {
        await card.getByRole("button", { name: `Copy ${label}`, exact: true }).click();
        await expect(card.getByRole("button", { name: `${label} copied` })).toBeVisible();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
      }
    }
    expect(await page.locator("body").innerText()).not.toMatch(CLAIMS);
    await page.getByRole("button", { name: "Back" }).click();
    await expect(row).toBeVisible();

    // The site runs without the redirect after a fault. The records stay.
    handshake = { ...NAME, redirectRunning: false };
    await page.reload();
    await expect(row).toContainText(NOT_RUNNING);
    await row.click();
    await expect(page.getByRole("region", { name: "TLSA record" })).toBeVisible();

    // The server gives no report while its entrance is not up: nothing redirects.
    handshake = NAME;
    await page.reload();
    await expect(row).toContainText("club.hns-test");
    await expect(row).toContainText(NOT_RUNNING);
    handshake = null;
    await page.reload();
    await expect(page.getByText("songs.example.com")).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(actions).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Domains opens one Handshake records page, checks the public zone and keeps calm, wrong, unconfirmed, unavailable and matched states on one page", async ({ page, context }, info) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const OTHER_SPKI = "ff".repeat(32);
  // Start with empty/NXDOMAIN public zone (fresh setup before records propagate).
  const hnsDns = await startWireDnsFixture(({ type }) => {
    if (type === DNS_TYPE_CODES.A || type === DNS_TYPE_CODES.TLSA) {
      return { rcode: 3, ad: true, answers: [] };
    }
    return { rcode: 0, ad: true, answers: [] };
  });
  const f = await hostedWizardFixture({
    signingOrigin: "https://signing.fixture.example",
    preVerifyDns: false,
    handshake: NAME,
    handshakeResolver: { host: hnsDns.host, port: hnsDns.port, timeoutMs: 2000 },
  });
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: f.origin });
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill("Harbor Lights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading(page, "Domains")).toBeVisible();

    const row = page.getByRole("region", { name: "Handshake name" });
    await expect(row).toContainText("club.hns-test");
    // The name is signed into the host policy: no field can rename it, only open its records.
    await expect(row.getByRole("textbox")).toHaveCount(0);
    await row.getByRole("button", { name: "Open Handshake records for club.hns-test", exact: true }).click();

    await expect(heading(page, "Connect your Handshake name")).toBeVisible();
    await expect(page.locator('main bdi[dir="ltr"]')).toHaveText("club.hns-test");
    // Before Check runs, no tick is shown.
    await expect(page.getByRole("img", { name: "Matches" })).toHaveCount(0);
    const copyAllBtn = page.getByRole("button", { name: "Copy all", exact: true });
    const checkBtn = page.getByRole("button", { name: "Check", exact: true });
    const copyBoxDesktop = (await copyAllBtn.boundingBox())!;
    const checkBoxDesktop = (await checkBtn.boundingBox())!;
    expect(copyBoxDesktop.x).toBeLessThan(checkBoxDesktop.x);
    // Desktop DOM/Tab order matches visual order: Copy all before Check.
    expect(
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll("main button")].map((el) => el.textContent?.trim());
        return buttons.indexOf("Copy all") < buttons.indexOf("Check");
      }),
    ).toBe(true);
    expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual([]);

    // Copy all writes full FQDNs with trailing dots.
    await copyAllBtn.click();
    await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `club.hns-test. A 203.0.113.10\n_443._tcp.club.hns-test. TLSA 3 1 1 ${SPKI}`,
    );

    // Phone layout stacks buttons with Check first both visually AND in DOM/Tab order.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const buttons = [...document.querySelectorAll("main button")].map((el) => el.textContent?.trim());
          const checkIdx = buttons.indexOf("Check");
          const copyIdx = buttons.findIndex((text) => text === "Copy all" || text === "Copied");
          return checkIdx >= 0 && copyIdx > checkIdx;
        }),
      )
      .toBe(true);
    const copyBoxPhone = (await page.getByRole("button", { name: /Copy all|Copied/ }).boundingBox())!;
    const checkBoxPhone = (await checkBtn.boundingBox())!;
    expect(checkBoxPhone.y).toBeLessThan(copyBoxPhone.y);
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

    // First Check (NXDOMAIN): calm "Not found yet", NO red border, NO error alert.
    await checkBtn.click();
    await expect(page.getByRole("status")).toHaveText("Not found yet.");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Not found yet", { exact: true })).toHaveCount(2);
    await expect(page.getByText("Doesn’t match", { exact: true })).toHaveCount(0);
    await expect(page.locator("section.border-destructive")).toHaveCount(0);

    // Second Check: A matches (AD=1), TLSA is different (Doesn't match), extra AAAA must be removed.
    hnsDns.setHandler(({ name, type }) => {
      if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
        return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
      }
      if (name === "club.hns-test." && type === DNS_TYPE_CODES.AAAA) {
        return { ad: true, answers: [{ name, type: "AAAA", value: "2001:db8::1" }] };
      }
      if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
        return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${OTHER_SPKI}` }] };
      }
      return { rcode: 0, ad: true, answers: [] };
    });
    await checkBtn.click();
    await expect(page.getByRole("alert")).toHaveText("Correct the marked records.");
    await expect(page.getByText(/Save the whole list again/i)).toHaveCount(0);
    await expect(page.locator("section.border-destructive")).toHaveCount(1);
    await expect(page.getByRole("img", { name: "Matches" })).toHaveCount(1);
    await expect(page.getByText("Doesn’t match", { exact: true })).toBeVisible();
    await expect(page.getByText("Remove", { exact: true })).toBeVisible();
    await expect(page.getByText("Found", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /AAAA/ })).toHaveCount(0);
    const copyTlsa = page.getByRole("button", { name: /Copy TLSA/ });
    await expect(copyTlsa).toHaveCount(1);
    await copyTlsa.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`3 1 1 ${SPKI}`);
    await page.screenshot({ path: info.outputPath("installed-handshake-wrong-390.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: info.outputPath("installed-handshake-wrong-1440.png") });

    // Third Check: unsigned (AD=0) matching records stay without ticks and say "Not confirmed yet."
    hnsDns.setHandler(({ name, type }) => {
      if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
        return { ad: false, answers: [{ name, type: "A", value: "203.0.113.10" }] };
      }
      if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
        return { ad: false, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI}` }] };
      }
      return { rcode: 0, ad: false, answers: [] };
    });
    await checkBtn.click();
    await expect(page.getByRole("status")).toHaveText("Not confirmed yet.");
    await expect(page.getByRole("img", { name: "Matches" })).toHaveCount(0);
    await expect(page.locator("section.border-destructive")).toHaveCount(0);

    // Clipboard failure expands full TLSA value with select-all so it can be copied manually.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error("clipboard blocked")),
        },
      });
    });
    await expect(page.getByText(`3 1 1 ${SPKI}`, { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: /Copy TLSA/ }).click();
    const expandedTlsa = page.getByText(`3 1 1 ${SPKI}`, { exact: true });
    await expect(expandedTlsa).toBeVisible();
    await expect(expandedTlsa).toHaveClass(/select-all/);

    // Resolver outage: never claims a tick it has not seen.
    hnsDns.setHandler(() => ({ rcode: 2, ad: true }));
    await checkBtn.click();
    await expect(page.getByRole("alert").first()).toHaveText("Couldn’t check right now.");
    await expect(page.getByRole("img", { name: "Matches" })).toHaveCount(0);

    // Public zone now serves DNSSEC-validated (AD=1) exact A and TLSA with no extra records.
    hnsDns.setHandler(({ name, type }) => {
      if (name === "club.hns-test." && type === DNS_TYPE_CODES.A) {
        return { ad: true, answers: [{ name, type: "A", value: "203.0.113.10" }] };
      }
      if (name === "_443._tcp.club.hns-test." && type === DNS_TYPE_CODES.TLSA) {
        return { ad: true, answers: [{ name, type: "TLSA", value: `3 1 1 ${SPKI}` }] };
      }
      return { rcode: 0, ad: true, answers: [] };
    });
    await checkBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status")).toHaveText("Your records are right.");
    await expect(page.getByText(/takes a few hours/i)).toHaveCount(0);
    await expect(page.getByRole("img", { name: "Matches" })).toHaveCount(2);
    const continueBtn = page.getByRole("button", { name: "Continue", exact: true });
    await expect(continueBtn).toBeVisible();
    // Focus moves to Continue instead of dropping to document.body when Check unmounts.
    await expect(continueBtn).toBeFocused();
    await page.screenshot({ path: info.outputPath("installed-handshake-matched-1440.png") });

    await continueBtn.click();
    await expect(heading(page, "Domains")).toBeVisible();
    await expect(row.getByRole("img", { name: "Matches" })).toBeVisible();

    // Arabic copy: lang="ar" only on Arabic text (never on English shell chrome), name inside <bdi dir="ltr">.
    await page.goto(f.origin + "/?setup=linux-web2&lang=ar");
    await expect(heading(page, "Domains")).toBeVisible();
    const arOpenBtn = page.getByRole("button", { name: "افتح سجلات Handshake للاسم club.hns-test", exact: true });
    await expect(arOpenBtn).toHaveAttribute("lang", "ar");
    await expect(arOpenBtn.locator('bdi[dir="ltr"]')).toHaveText("club.hns-test");
    await arOpenBtn.click();
    await expect(heading(page, "اربط اسم Handshake الخاص بك")).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("سجلاتك صحيحة.");
    expect(
      await page.locator("header").evaluate((el) => el.closest("[lang]")?.getAttribute("lang") ?? null),
    ).toBe("en");
    expect(
      await page
        .locator('nav[aria-label="Setup steps"]')
        .evaluate((el) => el.closest("[lang]")?.getAttribute("lang") ?? null),
    ).toBe("en");
    expect(
      await page.locator("main h1").evaluate((el) => el.closest("[lang]")?.getAttribute("lang") ?? null),
    ).toBe("ar");
    await expect(page.getByRole("button", { name: "متابعة", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "متابعة", exact: true }).click();

    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading(page, "Domains")).toBeVisible();
    await page.getByRole("button", { name: "Add Web2 domain", exact: true }).click();
    await page.getByLabel("Domain").fill("songs.example.com");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading(page, "Connect your domain")).toBeVisible();
    const challenge = (await f.state()).dns!.challenge!;
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    f.dnsAnswers.a.set("songs.example.com", ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading(page, "Domains")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading(page, "Connect speech")).toBeVisible();
  } finally {
    await f.close();
    await hnsDns.close();
    process.chdir(previous);
  }
});

test("A site without a Handshake name sees no Handshake row or page", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    signingOrigin: "https://signing.fixture.example",
    preVerifyDns: false,
    handshake: null,
  });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill("Harbor Lights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading(page, "Domains")).toBeVisible();
    await expect(page.getByRole("region", { name: "Handshake name" })).toHaveCount(0);
    await expect(page.getByText(/Handshake/)).toHaveCount(0);

    await page.getByRole("button", { name: "Add Web2 domain", exact: true }).click();
    await page.getByLabel("Domain").fill("songs.example.com");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading(page, "Connect your domain")).toBeVisible();
    const challenge = (await f.state()).dns!.challenge!;
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    f.dnsAnswers.a.set("songs.example.com", ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading(page, "Domains")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading(page, "Connect speech")).toBeVisible();
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("Without a configured Handshake resolver, the setup records page omits Check and shows no ticks", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    signingOrigin: "https://signing.fixture.example",
    preVerifyDns: false,
    handshake: NAME,
  });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill("Harbor Lights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Open Handshake records for club.hns-test", exact: true }).click();
    await expect(heading(page, "Connect your Handshake name")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Copy all", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "Matches" })).toHaveCount(0);
    expect(await page.locator("body").innerText()).not.toMatch(CLAIMS);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("Built Storybook Handshake screens match layout and produce phone and desktop pictures", async ({ browser }, info) => {
  const root = fileURLToPath(new URL("../dist/storybook", import.meta.url));
  const indexPath = join(root, "index.json");
  test.skip(!existsSync(indexPath), "Built Storybook directory is absent in standalone browser run.");

  const index = JSON.parse(await readFile(indexPath, "utf8")) as {
    entries: Record<string, { type: string; id: string; title: string; name: string }>;
  };
  const wanted: readonly [string, string, string][] = [
    ["Wizard/Screens/Handshake name", "connect-handshake", "connect-handshake"],
    ["Wizard/Screens/Handshake name", "handshake-confirming", "handshake-confirming"],
    ["Wizard/Screens/Handshake name", "handshake-record-mismatch", "handshake-record-mismatch"],
    ["Wizard/Screens/Handshake name", "connect-handshake-arabic", "connect-handshake-arabic"],
    ["Wizard/Screens/Handshake name", "connect-handshake-server-records", "connect-handshake-server-records"],
    ["Wizard/Screens/Handshake name", "handshake-not-found", "handshake-not-found"],
    ["Wizard/Screens/Handshake name", "handshake-unconfirmed", "handshake-unconfirmed"],
    ["Wizard/Screens/Handshake name", "handshake-server-matched", "handshake-server-matched"],
    ["Wizard/Screens/Handshake name", "handshake-check-failed", "handshake-check-failed"],
    ["Wizard/Screens/Setup", "addresses-handshake-name", "addresses-handshake-name"],
    ["Wizard/Screens/Setup", "connect-wallet", "connect-wallet"],
  ];

  const types: Record<string, string> = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".png": "image/png",
  };
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url!, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
    try {
      const body = await readFile(join(root, path === "/" ? "index.html" : path));
      response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const entries = Object.values(index.entries);
    for (const [label, viewport, rail] of [
      ["390", { width: 390, height: 844 }, false],
      ["1440", { width: 1440, height: 900 }, true],
    ] as const) {
      const context = await browser.newContext({ viewport, colorScheme: "dark" });
      const page = await context.newPage();
      try {
        for (const [title, storyName, slug] of wanted) {
          const entry = entries.find((e) => e.type === "story" && e.title === title && e.name === storyName);
          expect(entry, `Missing Storybook entry ${title} / ${storyName}`).toBeTruthy();
          await page.goto(`${origin}/iframe.html?id=${entry!.id}&viewMode=story`);
          await page.waitForSelector("#storybook-root main", { timeout: 15000 });
          await page.evaluate(() => document.fonts.ready);
          expect(
            await page.evaluate(setupLayoutProblems, { rail }),
            `${label} ${title} / ${storyName}`,
          ).toEqual([]);
          await page.screenshot({ path: info.outputPath(`storybook-${slug}-${label}.png`) });
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
