// Ways the page can fail the owner before Approval 1:
// 1. It never shows which account MOSS connected.
// 2. "Use another wallet" returns the same account, or needs a second click.
// 3. A refused change signs the owner out of MOSS anyway.
// 4. Closing the window leaves the old wallet chosen, or leaves no way forward.
// 5. A wallet that the services file does not name is prepared, or the owner sees a code.
// 6. The button stays after the approval is signed.
// 7. A site is signed without comments for good, and the owner was not told.
// The setup, journal, HTTP server, page and signing helper are real. MOSS is a
// stand-in that remembers its account until it is told to disconnect.
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  firstWallet, secondWallet, signingOrigin, walletSwitchFixture,
} from "../../../test/fixtures/web2-wallet-switch.ts";
import { OPERATOR_SIGNING_CONTENT_SECURITY_POLICY } from "../../../packages/community-setup/operator-signing-preflight.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const different = "This server is set up for a different wallet.";

async function moss(context: BrowserContext) {
  const state = { session: undefined as string | undefined, next: firstWallet as string, calls: [] as string[], signed: [] as string[] };
  await context.exposeBinding("mossCall", async (_, method: string, data?: { message: { controller: string } }) => {
    state.calls.push(method);
    if (method === "disconnect") {
      state.session = undefined;
      return { status: "disconnected" };
    }
    if (method === "signData") {
      state.signed.push(data!.message.controller);
      return { status: "success", signature: "0x01" };
    }
    // As MOSS does, return the remembered account without asking.
    if (state.next === "hold" && !state.session) return new Promise(() => {});
    state.session ??= state.next;
    return { status: "connected", network: "testnet", address: state.session };
  });
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  await context.route(signingOrigin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[\w.-]+)$/.test(file)) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
      headers: { "content-security-policy": OPERATOR_SIGNING_CONTENT_SECURITY_POLICY, "referrer-policy": "strict-origin" },
      body: await readFile(dist + file),
    });
  });
  await context.route("https://account.megaeth.com/**", async (route) => {
    if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs")
      return route.fulfill({ contentType: "text/javascript", body: penpal });
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><script type="module">
        import { connect, WindowMessenger } from "/fixture-penpal.mjs";
        const call = (name) => (value) => window.mossCall(name, value?.data);
        const c = connect({ messenger: new WindowMessenger({ remoteWindow: parent, allowedOrigins: [${JSON.stringify(signingOrigin)}] }),
          methods: { status: () => ({ status: "disconnected" }), connect: call("connect"), disconnect: call("disconnect"), signData: call("signData") } });
        await (await c.promise).ready();</script>`,
    });
  });
  return state;
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** The value next to a label on an approval page. */
const row = (page: Page, label: string) =>
  page.locator("dl > div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");

function cleanups() {
  const work: Array<() => Promise<void>> = [];
  return { after: (cleanup: () => Promise<void>) => void work.unshift(cleanup), run: async () => { for (const cleanup of work) await cleanup(); } };
}

test("Approval 1 shows the connected wallet and one click connects another", async ({ page, context }, info) => {
  const t = cleanups();
  try {
    const f = await walletSwitchFixture(t);
    const setup = await f.open();
    const wallet = await moss(context);
    await page.goto((await f.serve(setup, dist)) + "/?setup=linux-web2");
    await button(page, "Connect wallet").click();
    await expect(heading(page, "Register your community")).toBeVisible();
    await expect(row(page, "Connected wallet")).toHaveText(firstWallet);
    expect(wallet.calls).not.toContain("disconnect");
    expect(wallet.signed).toEqual([]);
    for (const [name, width] of [["desktop", 1440], ["phone", 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(setupLayoutProblems, { rail: width > 1000 })).toEqual([]);
      await page.screenshot({ path: info.outputPath(name + ".png"), fullPage: true });
    }
    // The choice is still shown after a reload.
    await page.reload();
    await expect(row(page, "Connected wallet")).toHaveText(firstWallet);

    // Closing the window leaves a page that can connect, whether MOSS was
    // already asking or the server was still clearing the earlier choice.
    for (const moment of ["asking", "clearing"]) {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const clear = "**/api/web2/selection-clear";
      if (moment === "clearing") await page.route(clear, async (route) => { await held; await route.continue(); });
      wallet.next = "hold";
      wallet.calls.length = 0;
      const opening = page.waitForEvent("popup");
      const sent = page.waitForRequest(clear);
      await button(page, "Use another wallet").click();
      const popup = await opening;
      await sent;
      if (moment === "asking") await expect.poll(() => wallet.calls).toEqual(["disconnect", "connect"]);
      await popup.close();
      // The page checks for a closed window every 100 ms.
      if (moment === "clearing") await page.waitForTimeout(300);
      release();
      await expect(heading(page, "Connect your wallet")).toBeVisible();
      await expect(page.getByText("Connecting didn’t finish. Try again.", { exact: true })).toBeVisible();
      expect((await f.read()).request).toBeNull();
      if (moment === "clearing") expect(wallet.calls).toEqual([]);
      await page.unroute(clear);
      wallet.next = firstWallet;
      await button(page, "Connect wallet").click();
      await expect(row(page, "Connected wallet")).toHaveText(firstWallet);
    }

    // A typing mistake: back to the name, and the corrected one is asked for.
    await button(page, "Back").click();
    await expect(heading(page, "Name your community")).toBeVisible();
    expect((await f.read()).request).toBeNull();
    await page.getByLabel("Community name").fill("Corrected Name");
    await button(page, "Continue").click();
    await expect(heading(page, "Connect storage")).toBeVisible();
    await button(page, "Save").click();
    await expect(heading(page, "Domains")).toBeVisible();
    await button(page, "Continue").click();
    await button(page, "Connect wallet").click();
    await expect(row(page, "Community")).toHaveText("Corrected Name");

    wallet.next = secondWallet;
    wallet.calls.length = 0;
    await button(page, "Use another wallet").click();
    await expect(row(page, "Connected wallet")).toHaveText(secondWallet);
    expect(wallet.calls).toEqual(["disconnect", "connect", "connect"]);
    expect((await f.read()).request.controller).toBe(secondWallet);

    await button(page, "Approve").click();
    await expect.poll(async () => (await f.read()).controllerSignature).toBe("0x01");
    expect(wallet.signed).toEqual([secondWallet]);
    await expect(button(page, "Use another wallet")).toHaveCount(0);
  } finally {
    await t.run();
  }
});

for (const [comments, lang, label, value] of [
  [true, "en", "Votes and comments", "On"],
  [false, "en", "Votes and comments", "Off, can’t be added later"],
  [true, "ar", "التصويت والتعليقات", "مفعّلة"],
  [false, "ar", "التصويت والتعليقات", "غير مفعّلة، ولا يمكن إضافتها لاحقًا"],
] as const)
test(`Approval 1 says that votes and comments are ${comments ? "on" : "off"} (${lang})`, async ({ page, context }, info) => {
  const t = cleanups();
  try {
    const f = await walletSwitchFixture(t);
    const setup = await f.open({ comments });
    await moss(context);
    await page.goto((await f.serve(setup, dist)) + "/?setup=linux-web2&lang=" + lang);
    await button(page, "Connect wallet").click();
    await expect(heading(page, "Register your community")).toBeVisible();
    await expect(row(page, label)).toHaveText(value);
    await page.setViewportSize({ width: 390, height: 900 });
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    await page.screenshot({ path: info.outputPath("comments.png"), fullPage: true });
  } finally {
    await t.run();
  }
});

test("a change refused by the server keeps MOSS signed in and shows a plain sentence", async ({ page, context }) => {
  const t = cleanups();
  try {
    const f = await walletSwitchFixture(t);
    const setup = await f.open();
    const wallet = await moss(context);
    await page.goto((await f.serve(setup, dist)) + "/?setup=linux-web2");
    await button(page, "Connect wallet").click();
    await expect(button(page, "Use another wallet")).toBeVisible();
    // Approved in another tab. This page still shows the button, at its old revision.
    const revision = setup.snapshot().revision;
    await setup.send("authorize", { revision, signature: "0x01" });
    await page.route("**/api/web2/selection-clear", async (route) => {
      const data = { ...route.request().postDataJSON(), revision: setup.snapshot().revision };
      await route.continue({ postData: JSON.stringify(data) });
    });
    await button(page, "Use another wallet").click();
    await expect(page.getByText("The wallet can’t be changed anymore. Continue with the wallet you connected.")).toBeVisible();
    await expect(page.locator("main")).not.toContainText("web2_");
    expect(wallet.calls).not.toContain("disconnect");
    expect((await f.read()).request.controller).toBe(firstWallet);
  } finally {
    await t.run();
  }
});

test("a wallet that the services file does not name is refused at once", async ({ page, context }, info) => {
  const t = cleanups();
  try {
    const f = await walletSwitchFixture(t);
    const setup = await f.open({ controller: secondWallet });
    const wallet = await moss(context);
    const prepares: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/web2/prepare")) prepares.push(request.postDataJSON().controller);
    });
    await page.goto((await f.serve(setup, dist)) + "/?setup=linux-web2");
    await button(page, "Connect wallet").click();
    await expect(page.getByText(different, { exact: true })).toBeVisible();
    await expect(row(page, "Connected wallet")).toHaveText(firstWallet);
    await expect(row(page, "Wallet to use")).toHaveText(secondWallet);
    await expect(page.locator("main")).not.toContainText("web2_");
    expect(prepares).toEqual([]);
    await page.setViewportSize({ width: 390, height: 900 });
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    await page.screenshot({ path: info.outputPath("different-wallet.png"), fullPage: true });

    wallet.next = secondWallet;
    await button(page, "Use another wallet").click();
    await expect(heading(page, "Register your community")).toBeVisible();
    await expect(row(page, "Connected wallet")).toHaveText(secondWallet);
    expect(prepares).toEqual([secondWallet]);
  } finally {
    await t.run();
  }
});

test("an earlier unsigned choice of the wrong wallet cannot reach Approval 1", async ({ page, context }) => {
  const t = cleanups();
  try {
    const f = await walletSwitchFixture(t);
    await f.prepare(await f.open(), firstWallet);
    const setup = await f.open({ controller: secondWallet });
    const wallet = await moss(context);
    wallet.session = firstWallet;
    wallet.next = secondWallet;
    await page.goto((await f.serve(setup, dist)) + "/?setup=linux-web2");
    await expect(page.getByText(different, { exact: true })).toBeVisible();
    await expect(button(page, "Approve")).toHaveCount(0);
    await button(page, "Use another wallet").click();
    await expect(row(page, "Connected wallet")).toHaveText(secondWallet);
    await expect(button(page, "Approve")).toBeVisible();
    expect(wallet.signed).toEqual([]);
  } finally {
    await t.run();
  }
});
