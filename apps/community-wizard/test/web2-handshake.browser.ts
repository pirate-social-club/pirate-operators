import { test, expect, type Page } from "@playwright/test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { createWizardServer } from "../server/http.ts";
import { handshakeRecords, type Web2HandshakeView } from "../server/web2-handshake-records.ts";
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

for (const [title, handshake] of [
  ["a signed Handshake name", NAME],
  ["no Handshake name", null],
] as const) {
  test(`Domains shows ${title} in one line and goes on`, async ({ page, context }) => {
    test.setTimeout(120_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const f = await hostedWizardFixture({ signingOrigin: "https://signing.fixture.example", preVerifyDns: false, handshake });
    try {
      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
      await page.goto(f.origin + "/?setup=linux-web2");
      await page.getByLabel("Community name").fill("Harbor Lights");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      f.filebase.accepted.set("token-alpha", 3);
      await page.getByLabel("Filebase key").fill("token-alpha");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(heading(page, "Domains")).toBeVisible();

      const row = page.getByRole("region", { name: "Handshake name" });
      if (handshake) {
        await expect(row).toContainText("club.hns-test");
        // It is part of the signed policy, so nothing here can change it.
        await expect(row.getByRole("button")).toHaveCount(0);
        await expect(row.getByRole("textbox")).toHaveCount(0);
      } else {
        await expect(row).toHaveCount(0);
        await expect(page.getByText(/Handshake/)).toHaveCount(0);
      }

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
}
