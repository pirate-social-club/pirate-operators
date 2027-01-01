import { test, expect, type Locator, type Page } from "@playwright/test";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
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
} from "../../../test/fixtures/web2-activation-community.ts";
import { createWizardServer } from "../server/http.ts";
import type { Web2Setup } from "../server/web2-setup.ts";

// Opens the built Wizard page against the real setup server, on a fresh setup
// and after a restart that left an owner approval unsigned or its preparation
// interrupted. The RPC, registrar, installer and signing site are simulated.
// Ways this could fail: Connect wallet or the signing window appears before the
// check passes, a refusal hides its code or cannot be retried, a stale block
// needs a click to clear, an interrupted step runs before the check passes, an
// outage is shown as a refusal, a recovered provider stays blocked, or the
// check delays an installation that the owner already approved.

// A stale block is checked again every five seconds.
test.describe.configure({ timeout: 60_000 });

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const cleanups: Array<() => unknown> = [];
test.afterEach(async () => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) await cleanup();
});

type Host = Awaited<ReturnType<typeof host>>;
/** The shared fixture uses its node:test context only to register cleanup. */
const newHost = (): Promise<Host> =>
  host({
    after: (cleanup: () => unknown) => {
      cleanups.push(cleanup);
    },
  } as unknown as TestContext);

interface Seen {
  windows: number;
  posts: string[];
}
async function load(page: Page, setup: Web2Setup): Promise<Seen> {
  const server = createWizardServer(
    undefined,
    dist,
    { infisical: false, cloudflare: false },
    { web2: setup, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const context = page.context();
  await context.route(`${SIGNING_ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Simulated signing site</title>" }),
  );
  const seen: Seen = { windows: 0, posts: [] };
  context.on("page", () => {
    seen.windows++;
  });
  page.on("request", (request) => {
    if (request.method() === "POST")
      seen.posts.push(new URL(request.url()).pathname.replace("/api/web2/", ""));
  });
  const { port } = server.address() as AddressInfo;
  await page.goto(`http://127.0.0.1:${port}/?setup=linux-web2`);
  return seen;
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const errorCode = (page: Page, code: string) => page.locator(`[data-error-code="${code}"]`);
const waiting = (page: Page) => page.getByText("Waiting for network confirmation…", { exact: true });
const shown = (locator: Locator) => expect(locator).toBeVisible({ timeout: 20_000 });
/** Reads once, so a button that shows briefly and then goes still fails. */
const absent = async (locator: Locator) => expect(await locator.count()).toBe(0);

async function fresh(page: Page, chain: ReturnType<typeof rpc>) {
  const { open } = await newHost();
  return load(page, (await open(chain, pair, { mediaStorage: savedStorage })).setup);
}

test("a fresh setup with a wrong pair shows the refusal code and no Connect wallet until it is corrected", async ({
  page,
}) => {
  const chain = rpc({ dance: OTHER });
  const seen = await fresh(page, chain);
  await shown(errorCode(page, "web2_activation_dance_community_mismatch"));
  await shown(heading(page, "Setup stopped"));
  await absent(button(page, "Connect wallet"));
  expect(seen).toEqual({ windows: 0, posts: ["signing-preflight"] });

  chain.state.dance = EXPECTED;
  await button(page, "Try again").click();
  await shown(button(page, "Connect wallet"));
  expect(seen).toEqual({ windows: 0, posts: ["signing-preflight", "signing-preflight"] });
});

const OLD = { id: "a".repeat(64), name: "old-community", paths: ["/var/lib/pirate-community/data"] };

test("a fresh setup names a container that uses its storage and shows no Connect wallet until it is gone", async ({
  page,
}) => {
  const { open, service } = await newHost();
  service.stateWriters = [OLD];
  const seen = await load(page, (await open(rpc(), pair, { mediaStorage: savedStorage })).setup);
  await shown(errorCode(page, "unregistered_state_writer"));
  await shown(page.getByText("uses this community’s storage: old-community."));
  await absent(button(page, "Connect wallet"));
  expect(seen).toEqual({ windows: 0, posts: ["signing-preflight"] });

  service.stateWriters = [];
  await button(page, "Try again").click();
  await shown(button(page, "Connect wallet"));
  expect(seen.windows).toBe(0);
});

test("a saved registration approval without activities names the container before Approve", async ({ page }) => {
  const { open, service } = await newHost();
  await (await open(rpc(), pair, { activation: undefined })).send("prepare", selection);
  service.stateWriters = [OLD];
  const seen = await load(page, (await open(rpc(), pair, { activation: undefined })).setup);
  await shown(page.getByText("uses this community’s storage: old-community."));
  await absent(button(page, "Approve"));
  expect(seen).toEqual({ windows: 0, posts: ["signing-preflight"] });

  service.stateWriters = [];
  await button(page, "Try again").click();
  await shown(heading(page, "Register your community"));
  expect(seen.windows).toBe(0);
});

test("a fresh setup waits out a stale safe block without a click", async ({ page }) => {
  const chain = rpc({ fault: "stale" });
  const seen = await fresh(page, chain);
  await shown(waiting(page));
  await absent(button(page, "Connect wallet"));
  chain.state.fault = undefined;
  await shown(button(page, "Connect wallet"));
  expect(seen.windows).toBe(0);
  expect(seen.posts.length).toBeGreaterThan(1);
  expect(new Set(seen.posts)).toEqual(new Set(["signing-preflight"]));
});

test("a fresh setup with the provider offline stays unavailable until Try again", async ({ page }) => {
  const chain = rpc({ fault: "offline" });
  await fresh(page, chain);
  await shown(page.getByText("Signing window is unavailable. Try again.", { exact: true }));
  await absent(button(page, "Connect wallet"));
  chain.state.fault = undefined;
  await button(page, "Try again").click();
  await shown(button(page, "Connect wallet"));
});

const interrupted = async (): Promise<never> => {
  throw new Error("simulated interruption");
};
const unexpected = async (): Promise<never> => {
  throw new Error("unexpected host effect");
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
      await expect(wizard.send("prepare", selection)).rejects.toThrow("simulated interruption");
      expect(wizard.view().enrollmentStep).toBe("prepare");
      expect(wizard.view().selection).not.toBeNull();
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
          apply: unexpected,
          status: unexpected,
          close: async () => {},
        },
      });
      await expect(planning.send("installation-prepare")).rejects.toThrow("simulated interruption");
      expect(planning.view().installPlan).toBeNull();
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
  test(`${name} with a wrong pair never reaches the wallet`, async ({ page }) => {
    const fixture = await newHost();
    await save(fixture);
    const seen = await load(page, (await fixture.open(rpc({ dance: OTHER }))).setup);
    await shown(errorCode(page, "web2_activation_dance_community_mismatch"));
    await absent(button(page, "Approve"));
    expect(seen).toEqual({ windows: 0, posts: ["signing-preflight"] });
  });

  test(`${name} waits out a stale safe block without a click`, async ({ page }) => {
    const fixture = await newHost();
    await save(fixture);
    const chain = rpc({ fault: "stale" });
    const seen = await load(page, (await fixture.open(chain)).setup);
    await shown(waiting(page));
    await absent(button(page, "Approve"));
    expect(new Set(seen.posts)).toEqual(new Set(["signing-preflight"]));
    chain.state.fault = undefined;
    await shown(heading(page, title));
    expect(seen.windows).toBe(0);
    expect(seen.posts.filter((action) => action !== "signing-preflight")).toEqual(steps);
  });

  test(`${name} waits for an offline provider, then can be signed`, async ({ page }) => {
    const fixture = await newHost();
    await save(fixture);
    const chain = rpc({ fault: "offline" });
    const seen = await load(page, (await fixture.open(chain)).setup);
    await shown(errorCode(page, "web2_activation_community_check_unavailable"));
    await absent(button(page, "Approve"));
    expect(seen.windows).toBe(0);

    chain.state.fault = undefined;
    await button(page, "Try again").click();
    await shown(heading(page, title));
    expect(seen.windows).toBe(0);
    const opening = page.waitForEvent("popup");
    await button(page, "Approve").click();
    await opening;
    expect(seen.windows).toBe(1);
  });
}

// With its storage saved too, nothing before the wallet page is left to do. The
// signing check of that page must still not run for a setup that is past it.
for (const mediaStorage of [undefined, savedStorage])
test(`an approved installation${mediaStorage ? " with saved storage" : ""} reconciles to registration with the provider offline`, async ({ page }) => {
  const { open, service } = await newHost();
  const first = await open(rpc());
  await first.send("prepare", selection);
  await first.send("authorize", { signature: SIGNATURE });
  await first.send("installation-prepare");
  service.applyFails = true;
  await expect(
    first.send("install", { ...approval, installationSignature: SIGNATURE }),
  ).rejects.toThrow("simulated interruption");
  service.registration = "consumed";
  const chain = rpc({ fault: "offline" });
  // As on a real host, publishing arrives in a later delivery.
  const publishingDelivery = async () => "waiting" as const;
  const seen = await load(page, (await open(chain, pair, { publishingDelivery, ...(mediaStorage && { mediaStorage }) })).setup);
  await shown(heading(page, "Waiting for publishing"));
  expect(seen).toEqual({ windows: 0, posts: ["installation-observe", "reconcile"] });
  expect(chain.requests()).toBe(0);
});
