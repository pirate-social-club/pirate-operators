// The owner could be asked to approve code from an undisclosed gateway,
// or a stale list could survive Back. Stop before any wallet approval.
import { test, expect, type Page } from "@playwright/test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { firstWallet, walletSwitchFixture } from "../../../test/fixtures/web2-wallet-switch.ts";

const trusted = (page: Page) => page.locator("dl > div").filter({
  has: page.getByText("Allow member sign-in and trust code served by this site", { exact: true }),
}).locator("dd");
const approval = (page: Page) => page.getByRole("heading", { name: "Register your community", exact: true });

test("primary approval shows the submitted native origin and only adds the gateway after a fresh choice", async ({ page }) => {
  const host = fork(fileURLToPath(new URL("./web2-member-approval-host.ts", import.meta.url)), [], { execArgv: [] });
  const failed = new Promise<never>((_, reject) => host.once("exit", code => reject(Error("fixture exited " + code))));
  const writes: string[] = [];
  page.on("request", req => { if (req.url().endsWith("/authorize")) writes.push(req.url()); });
  const check = async (origins: string[]) => {
    const [submitted] = await Promise.race([once(host, "message"), failed]);
    expect(submitted.app.memberOrigins).toEqual(origins);
    await page.goto(submitted.url + "/?setup=linux-web2");
    for (const reopen of [false, true]) {
      if (reopen) await page.reload();
      await expect(approval(page)).toBeVisible();
      await expect(page.getByText("upstream.test", { exact: true })).toBeVisible();
      await expect(trusted(page)).toHaveText(submitted.app.memberOrigins);
      for (const origin of origins) await expect(page.getByText(origin, { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    }
    return submitted;
  };
  try {
    const native = await check(["https://site.eth"]);
    await expect(page.getByText("https://site.eth.limo", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Name your community" })).toBeVisible();
    const next = check(["https://site.eth", "https://site.eth.limo"]);
    host.send("prepare");
    const gateway = await next;
    expect(gateway.uri).not.toBe(native.uri);
    expect(gateway.challenge).not.toEqual(native.challenge);
    expect(writes).toEqual([]);
  } finally {
    if (host.connected) host.disconnect();
  }
});

test("ordinary approval has no member sign-in permissions", async ({ page }) => {
  const cleanup: (() => Promise<void>)[] = [];
  try {
    const f = await walletSwitchFixture({ after(fn) { cleanup.unshift(fn); } });
    const setup = await f.open();
    await f.prepare(setup, firstWallet);
    const app = JSON.parse(f.preparations[0]).config.app;
    expect(app.memberOrigins).toBeUndefined();
    const url = await f.serve(setup, fileURLToPath(new URL("../dist/", import.meta.url)));
    await page.goto(url + "/?setup=linux-web2");
    await expect(approval(page)).toBeVisible();
    await expect(page.getByText(new URL(app.origin).host, { exact: true })).toBeVisible();
    await expect(trusted(page)).toHaveCount(0);
  } finally {
    for (const close of cleanup) await close();
  }
});
