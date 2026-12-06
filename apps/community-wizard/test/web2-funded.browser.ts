import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// A funded policy on one open page: registration and top-up confirmations are
// observed until consumed, the top-up mutation runs exactly once, and a reload
// with both consumed never tops up again. Session expiry while polling a busy
// server ends the session; a dropped read does not.
test("funded enrollment observes registration and top-up to completion without a reload", async ({
  page,
  context,
}) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin="https://signing.fixture.example";
  const f = await hostedWizardFixture({ publishing: true, signingOrigin, scriptedInstallation: true, fundedEnrollment: true });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    // Controlled normal SDK iframe transport. No passkey/account emulator.
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    let cancel = false, changeAfterSign = false, accountChanged = false;
    await context.exposeBinding("wizardFixtureAccount",()=>({status:"connected",network:"testnet",address:accountChanged?f.nominatedOwner:f.prepareInput.controller}));
    const signedTypes: string[] = [];
    await context.exposeBinding("wizardFixtureSign", async (_,typed: unknown) => {
      const data = typed as { primaryType: string };
      signedTypes.push(data.primaryType);
      if (cancel) { cancel = false; return { status: "cancelled" }; }
      const signature=await f.sign(typed);
      if(changeAfterSign){changeAfterSign=false;accountChanged=true;}
      return { status: "success", signature };
    });
    await context.route(signingOrigin+"/**",async route=>{
      const path=new URL(route.request().url()).pathname;
      const file=path==="/operator-signing"?"moss-signing.html":path.slice(1);
      if(!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))return route.fulfill({status:404});
      await route.fulfill({contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript",headers:{
        "referrer-policy":"strict-origin","x-content-type-options":"nosniff","cache-control":"no-store","x-frame-options":"DENY","cross-origin-opener-policy":"unsafe-none",
        "content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "permissions-policy":'publickey-credentials-get=(self "https://account.megaeth.com"), publickey-credentials-create=(self "https://account.megaeth.com")',
      },body:await readFile("apps/community-wizard/dist/"+file)});
    });
    const initiateWindow=async(label:string)=>{
      const opening=page.waitForEvent("popup");
      await page.getByRole("button",{name:label,exact:true}).click();
      const popup=await opening;
      // The initiating Wizard action starts native MOSS directly. Both success
      // and native cancellation return through the same owned-window close.
      if(!popup.isClosed())await popup.waitForEvent("close");
    };
    await context.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        await route.fulfill({ contentType: "text/javascript", body: penpal });
        return;
      }
      await route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
        </script>` });
    });
    const requests: Array<{ path: string; method: string }> = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/"))
        requests.push({ path: url.pathname, method: request.method() });
    });
    const posts = (action: string) =>
      requests.filter((r) => r.path === "/api/web2/" + action && r.method === "POST").length;
    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });

    // The service-admitted preparation carries an allowance, so the policy
    // funds initial gas after registration.
    await expect(heading("Register your community")).toBeVisible();
    expect((await f.state()).fundingAvailable).toBe(true);
    await initiateWindow("Approve");
    await expect(heading("Install on this server")).toBeVisible();
    const before = f.broadcasts();
    await initiateWindow("Approve");

    // The installation redeems the registration; its confirmation is observed
    // on this page with read-only reconciles, never another broadcast.
    await expect.poll(() => f.broadcasts()).toBe(before + 1);
    await expect(heading("Registering your community")).toBeVisible();
    const reconciles = posts("reconcile");
    await expect.poll(() => posts("reconcile"), { timeout: 15000 }).toBeGreaterThanOrEqual(reconciles + 2);
    expect(f.broadcasts()).toBe(before + 1);
    expect(posts("topup")).toBe(0);

    // A reload while the server awaits a hosted answer polls read-only state.
    // A dropped read is transient; an ended pairing ends the session and stops
    // polling.
    const gate = f.holdNextStatus();
    await gate.entered;
    let stateReads = 0;
    await page.route("**/api/web2/state", async (route) => {
      stateReads++;
      if (stateReads === 1) return route.fallback();
      if (stateReads === 2) return route.abort("failed");
      if (stateReads === 3) return route.fallback();
      return route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"pairing_required"}' });
    });
    await page.reload();
    await expect(heading("Registering your community")).toBeVisible();
    await expect.poll(() => stateReads, { timeout: 10000 }).toBeGreaterThanOrEqual(3);
    await expect(heading("Registering your community")).toBeVisible();
    await expect(heading("Setup session ended")).toBeVisible({ timeout: 10000 });
    const readsAtEnd = stateReads;
    await page.waitForTimeout(4000);
    expect(stateReads).toBe(readsAtEnd);
    await page.unroute("**/api/web2/state");
    gate.release();
    await expect.poll(async () => (await f.state()).busy).toBe(false);

    // Confirmation without a reload: mining settles the registration, the
    // policy top-up runs exactly once, and its own confirmation is observed.
    await page.reload();
    await expect(heading("Registering your community")).toBeVisible();
    await f.mine();
    // One top-up request funds each recipient with its own transaction.
    const recipients = (await f.state()).recipients.length;
    expect(recipients).toBeGreaterThan(0);
    await expect.poll(() => posts("topup"), { timeout: 15000 }).toBe(1);
    // A refused top-up stops setup; report the server's reason if so.
    await expect
      .poll(async () => {
        const reason = await page.locator("[data-reason]").getAttribute("data-reason", { timeout: 100 }).catch(() => null);
        return reason ? `stopped: ${reason}` : f.broadcasts();
      })
      .toBe(before + 1 + recipients);
    await expect(heading("Registering your community")).toBeVisible();
    await f.mine();
    await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15000 });
    const ops = (await f.state()).enrollment!.operations.map((op) => [op.kind, op.state]);
    expect(ops).toEqual([["registration", "consumed"], ...Array(recipients).fill(["topup", "consumed"])]);

    // The allowance flag survives consumption; entering again must not top up.
    await page.reload();
    await expect(heading("Turn on publishing")).toBeVisible();
    expect((await f.state()).fundingAvailable).toBe(true);
    expect(posts("topup")).toBe(1);
    expect(f.broadcasts()).toBe(before + 1 + recipients);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
