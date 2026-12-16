// Opens the built Wizard page in Chromium against the real setup server, on a
// fresh setup and after a restart that left an owner approval unsigned or its
// preparation interrupted. Build the Wizard first. The RPC, registrar,
// installer and signing site are simulated.
// Ways this could fail: Connect wallet or the signing window appears before the
// check passes, a refusal hides its code or cannot be retried, a stale block
// needs a click to clear, an interrupted step runs before the check passes, an
// outage is shown as a refusal, a recovered provider stays blocked, or the
// check delays an installation that the owner already approved.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test, { after, before, type TestContext } from "node:test";
import { createWizardServer } from "../apps/community-wizard/server/http.ts";
import type { Web2Setup } from "../apps/community-wizard/server/web2-setup.ts";
import {
  approval,
  EXPECTED,
  host,
  OTHER,
  pair,
  rpc,
  savedStorage,
  selection,
  SIGNATURE,
  SIGNING_ORIGIN,
} from "./fixtures/web2-activation-community.ts";

interface Locator {
  count(): Promise<number>;
  click(): Promise<void>;
  waitFor(): Promise<void>;
}
interface Page {
  goto(url: string): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options: { name: string; exact: boolean }): Locator;
  getByText(text: string, options: { exact: boolean }): Locator;
  on(event: "request", listener: (request: { method(): string; url(): string }) => void): void;
  waitForEvent(event: "popup"): Promise<{ url(): string }>;
}
interface Context {
  newPage(): Promise<Page>;
  on(event: "page", listener: () => void): void;
  route(
    url: string,
    handler: (route: { fulfill(reply: { contentType: string; body: string }): Promise<void> }) => Promise<void>,
  ): Promise<unknown>;
  close(): Promise<void>;
}
interface Browser {
  newContext(): Promise<Context>;
  close(): Promise<void>;
}
const { chromium } = createRequire(
  new URL("../apps/community-wizard/package.json", import.meta.url),
)("@playwright/test") as { chromium: { launch(): Promise<Browser> } };
const dist = fileURLToPath(new URL("../apps/community-wizard/dist", import.meta.url));

let browser: Browser;
before(async () => {
  browser = await chromium.launch();
});
after(() => browser?.close());

async function load(t: TestContext, setup: Web2Setup) {
  const server = createWizardServer(
    undefined,
    dist,
    { infisical: false, cloudflare: false },
    { web2: setup, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const context = await browser.newContext();
  t.after(async () => {
    await context.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await context.route(`${SIGNING_ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Simulated signing site</title>" }),
  );
  const page = await context.newPage();
  const seen = { windows: 0, posts: [] as string[] };
  context.on("page", () => seen.windows++);
  page.on("request", (request) => {
    if (request.method() === "POST") seen.posts.push(new URL(request.url()).pathname.split("/").at(-1)!);
  });
  const { port } = server.address() as AddressInfo;
  await page.goto(`http://127.0.0.1:${port}/?setup=linux-web2`);
  return { page, seen };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const errorCode = (page: Page, code: string) => page.locator(`[data-error-code="${code}"]`);
const waiting = (page: Page) => page.getByText("Waiting for network confirmation…", { exact: true });

async function fresh(t: TestContext, chain: ReturnType<typeof rpc>) {
  const { open } = await host(t);
  return load(t, (await open(chain, pair, { mediaStorage: savedStorage })).setup);
}

test("a fresh setup with a wrong pair shows the refusal code and no Connect wallet until it is corrected", async (t) => {
  const chain = rpc({ dance: OTHER });
  const { page, seen } = await fresh(t, chain);
  await errorCode(page, "web2_activation_dance_community_mismatch").waitFor();
  await heading(page, "Setup stopped").waitFor();
  assert.equal(await button(page, "Connect wallet").count(), 0);
  assert.deepEqual(seen, { windows: 0, posts: ["signing-preflight"] });

  chain.state.dance = EXPECTED;
  await button(page, "Try again").click();
  await button(page, "Connect wallet").waitFor();
  assert.deepEqual(seen, { windows: 0, posts: ["signing-preflight", "signing-preflight"] });
});

test("a fresh setup waits out a stale safe block without a click", async (t) => {
  const chain = rpc({ fault: "stale" });
  const { page, seen } = await fresh(t, chain);
  await waiting(page).waitFor();
  assert.equal(await button(page, "Connect wallet").count(), 0);
  chain.state.fault = undefined;
  await button(page, "Connect wallet").waitFor();
  assert.equal(seen.windows, 0);
  assert(seen.posts.length > 1 && seen.posts.every((action) => action === "signing-preflight"));
});

test("a fresh setup with the provider offline stays unavailable until Try again", async (t) => {
  const chain = rpc({ fault: "offline" });
  const { page } = await fresh(t, chain);
  await page.getByText("Signing window is unavailable. Try again.", { exact: true }).waitFor();
  assert.equal(await button(page, "Connect wallet").count(), 0);
  chain.state.fault = undefined;
  await button(page, "Try again").click();
  await button(page, "Connect wallet").waitFor();
});

type Host = Awaited<ReturnType<typeof host>>;
const interrupted = async () => {
  throw new Error("simulated interruption");
};
async function registrationApproval({ open }: Host) {
  const wizard = await open(rpc());
  await wizard.send("prepare", selection);
  return wizard;
}
/** Each saved setup, the page it must reach, and the step the page has to run
 * on its own to get there. */
const savedSetups: Array<{
  name: string;
  save: (fixture: Host) => Promise<unknown>;
  title: string;
  steps: string[];
}> = [
  {
    name: "a setup interrupted before its registration approval",
    async save({ open }) {
      const wizard = await open(rpc(), pair, { pinConfiguration: interrupted });
      await assert.rejects(wizard.send("prepare", selection), /simulated interruption/);
      assert.equal(wizard.view().enrollmentStep, "prepare");
      assert(wizard.view().selection);
    },
    title: "Register your community",
    steps: ["resume-prepare"],
  },
  {
    name: "a saved registration approval",
    save: registrationApproval,
    title: "Register your community",
    steps: [],
  },
  {
    name: "a setup interrupted during installation planning",
    async save(fixture) {
      await (await registrationApproval(fixture)).send("authorize", { signature: SIGNATURE });
      const planning = await fixture.open(rpc(), pair, {
        installation: {
          prepare: interrupted,
          apply: async () => assert.fail("unexpected install"),
          status: async () => assert.fail("unexpected host read"),
          close: async () => {},
        },
      });
      await assert.rejects(planning.send("installation-prepare"), /simulated interruption/);
      assert.equal(planning.view().installPlan, null);
    },
    title: "Install on this server",
    steps: ["installation-prepare"],
  },
  {
    name: "a saved installation approval",
    async save(fixture) {
      const wizard = await registrationApproval(fixture);
      await wizard.send("authorize", { signature: SIGNATURE });
      await wizard.send("installation-prepare");
    },
    title: "Install on this server",
    steps: [],
  },
];
for (const { name, save, title, steps } of savedSetups) {
  test(`${name} with a wrong pair never reaches the wallet`, async (t) => {
    const fixture = await host(t);
    await save(fixture);
    const { page, seen } = await load(t, (await fixture.open(rpc({ dance: OTHER }))).setup);
    await errorCode(page, "web2_activation_dance_community_mismatch").waitFor();
    assert.equal(await button(page, "Approve").count(), 0);
    assert.deepEqual(seen, { windows: 0, posts: ["signing-preflight"] });
  });

  test(`${name} waits out a stale safe block without a click`, async (t) => {
    const fixture = await host(t);
    await save(fixture);
    const chain = rpc({ fault: "stale" });
    const { page, seen } = await load(t, (await fixture.open(chain)).setup);
    await waiting(page).waitFor();
    assert.equal(await button(page, "Approve").count(), 0);
    assert(seen.posts.every((action) => action === "signing-preflight"));
    chain.state.fault = undefined;
    await heading(page, title).waitFor();
    assert.equal(seen.windows, 0);
    assert.deepEqual(seen.posts.filter((action) => action !== "signing-preflight"), steps);
  });

  test(`${name} waits for an offline provider, then can be signed`, async (t) => {
    const fixture = await host(t);
    await save(fixture);
    const chain = rpc({ fault: "offline" });
    const { page, seen } = await load(t, (await fixture.open(chain)).setup);
    await errorCode(page, "web2_activation_community_check_unavailable").waitFor();
    assert.equal(await button(page, "Approve").count(), 0);
    assert.equal(seen.windows, 0);

    chain.state.fault = undefined;
    await button(page, "Try again").click();
    await heading(page, title).waitFor();
    assert.equal(seen.windows, 0);
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      button(page, "Approve").click(),
    ]);
    assert(popup);
    assert.equal(seen.windows, 1);
  });
}

test("an approved installation reconciles to registration with the provider offline", async (t) => {
  const { open, service } = await host(t);
  const first = await open(rpc());
  await first.send("prepare", selection);
  await first.send("authorize", { signature: SIGNATURE });
  await first.send("installation-prepare");
  service.applyFails = true;
  await assert.rejects(
    first.send("install", { ...approval, installationSignature: SIGNATURE }),
    /simulated interruption/,
  );
  service.registration = "consumed";
  const chain = rpc({ fault: "offline" });
  const { page, seen } = await load(t, (await open(chain)).setup);
  await heading(page, "Turn on publishing").waitFor();
  assert.deepEqual(seen, { windows: 0, posts: ["installation-observe", "reconcile"] });
  assert.equal(chain.requests(), 0);
});
