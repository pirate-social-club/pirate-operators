import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { createWizardServer } from "../server/http.ts";
import { handshakeRecords, type Web2HandshakeView } from "../server/web2-handshake-records.ts";
import type { Web2WizardView } from "../server/web2-setup.ts";

const SPKI = "4d".repeat(32);
const NAME = handshakeRecords({ hnsHostname: "club.hns-test", allowedSpkiSha256: [SPKI] }, "203.0.113.10");
const ORIGIN = "https://songs.example.com";
const RUNNING = "Redirect running";
const NOT_RUNNING = "Redirect not running";
/** Only a check from outside this server could say any of these. */
const CLAIMS = /verified|online|connected|live at club/i;

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });

/** A finished site, as the host reports it. */
function liveView(handshake: Web2HandshakeView | null): Web2WizardView {
  return {
    schema: "pirate.web2-wizard-view/1",
    revision: 1,
    phase: "running",
    busy: false,
    walletChangeAvailable: false,
    signingOrigin: ORIGIN,
    serverPublisher: null,
    publishing: { authorized: true, attached: true, live: true, pending: false, challenge: null, renewal: null } as unknown as Web2WizardView["publishing"],
    activation: null,
    mediaStorage: null,
    speechCredential: null,
    telegram: null,
    dns: null,
    ensMirror: null,
    handshake,
    communityAddress: null,
    supportedCommunityAddresses: [],
    notice: "Test",
    policy: {
      chainId: 6343,
      serviceOrigin: ORIGIN,
      admissionPolicy: { version: "1", sha256: "a".repeat(64) },
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    },
    selection: {
      name: "Harbor Lights",
      origin: ORIGIN,
      controller: "0x4444444444444444444444444444444444444444",
      publisher: "0x5555555555555555555555555555555555555555",
      communityId: `0x${"ab".repeat(32)}`,
      installationId: `0x${"ef".repeat(32)}`,
      configurationUri: "ipfs://test",
    },
    challenge: null,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } as unknown as Web2WizardView["enrollment"],
    enrollmentStep: "registered",
    controllerAuthorized: true,
    approvalExpired: false,
    registrationRetryRequired: false,
    installationUnconfirmed: false,
    fundingAvailable: false,
    fundingAuthorized: false,
    recipients: [],
    installationAvailable: true,
    installPlan: null,
    installationApproved: true,
    installationChallenge: null,
    observation: { planId: "web2-test", planDigest: "a".repeat(64), installationId: "test", state: "running" },
  };
}

test("Setup shows the community app's typeface from its own server", async ({ page }) => {
  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    { web2: { snapshot: () => liveView(null) } as never, authorizeWeb2: async () => {} },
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
    // One download: this page needs nothing from the full file.
    expect(fonts).toHaveLength(1);
    expect(new URL(fonts[0]).origin).toBe(origin);
    const response = await fetch(fonts[0]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("font/woff2");
    const source = await readFile(new URL("../../web/src/styles/fonts/InterVariable-core.woff2", import.meta.url));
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
        snapshot: () => liveView(handshake),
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
    const row = page.getByRole("region", { name: "Handshake name" });
    await expect(row).toContainText("club.hns-test");
    await expect(row).toContainText(RUNNING);
    await expect(row).not.toContainText(CLAIMS);

    await row.getByRole("button", { name: "Records for club.hns-test" }).click();
    await expect(heading(page, "Handshake records")).toBeVisible();
    await expect(page.getByText(RUNNING)).toBeVisible();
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
    await expect(page.getByText(RUNNING)).toHaveCount(0);
    await row.getByRole("button", { name: "Records for club.hns-test" }).click();
    await expect(page.getByText(NOT_RUNNING)).toBeVisible();
    await expect(page.getByRole("region", { name: "TLSA record" })).toBeVisible();

    // Without a report, the page says neither.
    handshake = NAME;
    await page.reload();
    await expect(row).toContainText("club.hns-test");
    await expect(page.getByText(/redirect/i)).toHaveCount(0);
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
  test(`Addresses shows ${title} in one line and goes on`, async ({ page, context }) => {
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
      await expect(heading(page, "Addresses")).toBeVisible();

      const row = page.getByRole("region", { name: "Handshake name" });
      if (handshake) {
        await expect(row).toContainText("club.hns-test");
        await expect(row).toContainText("Set on your server.");
        // It is part of the signed policy, so nothing here can change it.
        await expect(row.getByRole("button")).toHaveCount(0);
        await expect(row.getByRole("textbox")).toHaveCount(0);
      } else {
        await expect(row).toHaveCount(0);
        await expect(page.getByText("No Handshake name.", { exact: true })).toBeVisible();
      }

      await page.getByRole("button", { name: "Add domain", exact: true }).click();
      await page.getByLabel("Domain").fill("songs.example.com");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(heading(page, "Connect your domain")).toBeVisible();
      const challenge = (await f.state()).dns!.challenge!;
      f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
      f.dnsAnswers.a.set("songs.example.com", ["203.0.113.10"]);
      await page.getByRole("button", { name: "Check", exact: true }).click();
      await expect(heading(page, "Addresses")).toBeVisible();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(heading(page, "Connect speech")).toBeVisible();
    } finally {
      await f.close();
      process.chdir(previous);
    }
  });
}
