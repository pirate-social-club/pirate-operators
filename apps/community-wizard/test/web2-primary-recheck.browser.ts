import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createWizardServer } from "../server/http.ts";
import { liveView } from "./web2-live.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// The namespace test drives the paired API through to the TLS listener. Here
// replay its states and exercise the built Wizard, signing helper and SDK.
test("a moved site shows its destination, signs once and keeps waiting after reload", async ({ page, context }) => {
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({ signingOrigin });
  try {
    const controller = f.prepareInput.controller;
    const id = (digit: string) => "0x" + digit.repeat(64);
    const message = { origin: "https://upstream.test", communityId: id("3"), installationId: id("4"),
      enrollmentId: id("5"), hostFingerprint: id("1"), previousSequence: "4", nonce: id("6"),
      validUntil: String(Math.floor(Date.now() / 1000) + 30 * 86400) };
    const challenge = {
      domain: { name: "Pirate Handshake Primary", version: "1", chainId: 6343, verifyingContract: "0x" + "7".repeat(40) },
      primaryType: "PrimaryRecheck",
      types: { PrimaryRecheck: Object.keys(message).map(name => ({ name, type: name === "origin" ? "string"
        : ["previousSequence", "validUntil"].includes(name) ? "uint64" : "bytes32" })) },
      message,
    };
    const signed: unknown[] = [], posts: unknown[] = [];
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    await context.exposeBinding("fixtureSign", (_, data) => {
      signed.push(data);
      return { status: "success", signature: "0x1234" };
    });
    await context.route(signingOrigin + "/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
      if (!/^(moss-signing[.]html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) return route.fulfill({ status: 404 });
      await route.fulfill({ contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
        body: await readFile("apps/community-wizard/dist/" + file) });
    });
    await context.route("https://account.megaeth.com/**", async route => {
      if (new URL(route.request().url()).pathname === "/fixture.mjs")
        return route.fulfill({ contentType: "text/javascript", body: penpal });
      await route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(controller)}};
        const c=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),
          methods:{status:()=>account,connect:()=>account,signData:({data})=>window.fixtureSign(data)}});
        const remote=await c.promise;await remote.ready();</script>` });
    });
    let admitted = false, opening = false;
    await page.route("**/api/web2/*", async route => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1);
      if (action === "primary-recheck") posts.push(route.request().postDataJSON());
      else if (action !== "state" && action !== "signing-preflight") return route.fulfill({ status: 409 });
      const reply = await (await context.request.get(f.origin + "/api/web2/state")).json();
      if (!admitted) Object.assign(reply.view, {
        primaryChoice: { hostnameMode: "hns-primary", hostname: "upstream.test" },
        selection: { controller, origin: message.origin, communityId: message.communityId,
          installationId: message.installationId, name: "Studio" },
        ...(!opening && { primaryApproval: "hns_primary_approval_mismatch" }),
        primaryRecheck: { ipv4: "192.0.2.10", state: opening ? "opening" : posts.length ? "refused" : "required",
          challenge: posts.length ? null : challenge },
      });
      return route.fulfill({ json: reply });
    });
    await page.goto(f.origin + "/?setup=linux-web2");
    const approve = page.getByRole("button", { name: "Approve this server", exact: true });
    await expect(approve).toBeVisible();
    await expect(page.locator("main")).toContainText("upstream.test");
    await expect(page.locator("main")).toContainText("192.0.2.10");
    await page.reload();
    await approve.click();
    await expect(page.locator("main")).toContainText("many hours", { timeout: 15000 });
    await page.reload();
    await expect(page.locator("main")).toContainText("many hours");
    await expect(approve).toHaveCount(0);
    expect(signed).toEqual([challenge]);
    expect(posts).toEqual([{ revision: expect.any(Number), nonce: message.nonce, controllerSignature: "0x1234" }]);
    opening = true;
    await expect(page.locator("main")).toContainText("Opening your community", { timeout: 10000 });
    await page.reload();
    await expect(page.locator("main")).toContainText("Opening your community");
    await expect(approve).toHaveCount(0);
    await expect(page.getByText("Check your community")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Connect storage" })).toHaveCount(0);
    expect(signed).toHaveLength(1);
    expect(posts).toHaveLength(1);
    admitted = true;
    await expect(page.getByRole("heading", { name: "Connect storage" })).toBeVisible({ timeout: 10000 });
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

test("a completed installation keeps Settings but waits for verified member access without a queue", async ({ page }) => {
  let ready = false, failed = false;
  const finished = liveView();
  const snapshot = () => ({ ...finished, primaryReady: ready,
    primaryChoice: { hostnameMode: "hns-primary", hostname: "upstream.test" },
    selection: { ...finished.selection, origin: "https://upstream.test" },
    ...(failed ? { returned: true, primaryApproval: "hns_primary_approval_unreadable" } : {}) });
  const server = createWizardServer(undefined, fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false }, { web2: { snapshot } as never, authorizeWeb2: async () => {} });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing fixture port");
    await page.goto("http://127.0.0.1:" + address.port + "/?setup=linux-web2");
    const settings = page.getByRole("button", { name: "Settings", exact: true });
    const live = page.getByRole("heading", { name: "Check your community" });
    const link = page.getByRole("link", { name: "Open community" });
    for (const failure of [false, true]) {
      failed = failure;
      await page.reload();
      await expect(settings).toBeVisible();
      await expect(live).toHaveCount(0);
      await expect(link).toHaveCount(0);
      await expect(page.getByText(failed ? /Could not read the approval/ : /Opening your community/)).toBeVisible();
      await settings.click();
      await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
      await expect(link).toHaveCount(0);
    }
    await page.reload();
    await expect(settings).toBeVisible();
    failed = false;
    ready = true;
    await expect(live).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole("heading", { name: "Your community is live" })).toHaveCount(0);
    await expect(page.getByText(/Setup can’t confirm the permanent site/)).toBeVisible();
    await expect(link).toHaveAttribute("href", "https://upstream.test");
  } finally { server.close(); }
});
