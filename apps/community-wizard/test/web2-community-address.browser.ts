import { expect, test as base, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hostedOriginFixture, origin, roles } from "../../../test/fixtures/web2-hosted-origin.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

type Kind = "hns" | "ens";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const signingOrigin = "https://127.0.0.1:9443";

async function runner(
  page: Page,
  kinds: Kind[],
  dns: boolean,
  after: (cleanup: () => Promise<void>) => void,
) {
  const f = await hostedOriginFixture({ after });
  if (kinds.length) f.inputs.hostedOrigin!.verifier.kinds = kinds;
  else delete f.inputs.hostedOrigin;
  if (dns) {
    f.inputs.dns = await createWeb2DnsSetup({
      directory: f.directory,
      resolver: {
        resolveTxt: async () => [[f.inputs.dns!.snapshot().challenge!.value]],
        resolve4: async () => [],
        resolve6: async () => [],
      },
    });
  }
  // Already accepted storage and speech. No provider calls or wallet signatures.
  const unused = async (): Promise<never> => {
    throw Error("unexpected storage effect");
  };
  f.inputs.mediaStorage = {
    status: async () => ({
      generation: 1,
      savedAt: f.state.now,
      check: { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: f.state.now },
      observation: { outcome: "ok", checkedAt: f.state.now },
    }),
    activeGeneration: unused,
    activeGenerationNow: () => { throw Error("unexpected storage effect"); },
    checkAndSave: unused,
    reconcile: unused,
    recheckActive: unused,
    recheckIfUnavailable: unused,
    useToken: unused,
    goneThrough: async () => 0,
    isReturning: () => false,
    removalGeneration: unused,
    dispose() {},
  };
  f.inputs.signingOrigin = signingOrigin;
  let holdPreflight: (() => Promise<void>) | undefined;
  const preflights: { signingOrigin: string; openerOrigin: string }[] = [];
  f.inputs.checkSigningOrigin = async (input) => {
    preflights.push(input);
    if (holdPreflight) await holdPreflight();
  };
  const web2 = await f.open();
  const server = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  after(() => new Promise<void>((resolve) => {
    // The page outlives this fixture. Stop accepting requests before closing its connections.
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const target = server.address();
  if (!target || typeof target === "string") throw Error("missing fixture port");
  const local = "http://127.0.0.1:" + target.port;
  // Simulate only the connect reply in the owned window. The installed client
  // and the mounted handler still exchange their actual requests and views.
  await page.context().route(signingOrigin + "/operator-signing?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<script>
      const parentOrigin = ${JSON.stringify(local)};
      addEventListener("message", ({origin, data}) => {
        if (origin !== parentOrigin || data.purpose !== "connect") return;
        const {protocol, channel, purpose, network, requestDigest} = data;
        opener.postMessage({protocol, channel, purpose, network, requestDigest,
          kind:"response", status:"connected", address:${JSON.stringify(roles.controller)}}, parentOrigin);
      });
      opener.postMessage({protocol:"pirate.web2-moss-window/1", kind:"ready"}, parentOrigin);
    </script>`,
    }),
  );
  const writes: { action: string; body: unknown }[] = [];
  const preflightRequests: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().startsWith(local + "/api/web2/")) {
      const action = new URL(request.url()).pathname.split("/").pop()!;
      if (action === "signing-preflight") preflightRequests.push(request.postDataJSON());
      else writes.push({ action, body: request.postDataJSON() });
    }
  });
  await page.goto(local + "/?setup=linux-web2");
  await page.getByLabel("Community name").fill("Sound club");
  await button(page, "Continue").click();
  // Storage comes before the address, for every kind of address.
  await expect(page.getByRole("heading", { name: "Connect storage" })).toBeVisible();
  await button(page, "Save").click();
  await expect(page.getByRole("heading", { name: "Domains" })).toBeVisible();
  return {
    ...f,
    web2,
    writes,
    preflights,
    preflightRequests,
    local,
    setHoldPreflight(fn?: () => Promise<void>) {
      holdPreflight = fn;
    },
  };
}

const test = base.extend<{ start: (kinds: Kind[], dns?: boolean) => ReturnType<typeof runner> }>({
  start: async ({ page }, use) => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      await use((kinds, dns = false) => runner(page, kinds, dns, (cleanup) => cleanups.unshift(cleanup)));
    } finally {
      for (const cleanup of cleanups) await cleanup();
    }
  },
});

// Ways this can fail: one of the two Domains pages has no arrow; the arrow goes elsewhere
// than the step list; the saved key is asked for again or saved again; a name typed on
// Domains is lost on the way.
for (const kinds of [[], ["ens"]] as Kind[][])
  test(`the arrow on Domains ${kinds.length ? "with a name" : "for a web domain"} leads to Storage, and the saved key is not asked for again`, async ({ page, start }) => {
    const f = await start(kinds, !kinds.length);
    if (kinds.length) {
      await button(page, "Add ENS name").click();
      await page.getByLabel("ENS name").fill("sound.eth");
      await button(page, "Continue").click();
    }
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const step = (name: string) =>
      page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name, exact: true });
    const written = f.writes.length;
    for (const way of [button(page, "Back"), step("Storage")]) {
      await expect(heading("Domains")).toBeVisible();
      await way.click();
      await expect(heading("Connect storage")).toBeVisible();
      await expect(page.getByLabel("Filebase key")).toHaveValue("");
      await button(page, "Save").click();
      // Forward is the first step that is not done. With a name and a speech key that is the wallet.
      if (kinds.length) {
        await expect(heading("Connect your wallet")).toBeVisible();
        await step("Domains").click();
      }
    }
    await expect(heading("Domains")).toBeVisible();
    if (kinds.length) await expect(page.getByText("sound.eth", { exact: true })).toBeVisible();
    expect(f.writes.slice(written)).toEqual([]);
  });

for (const kind of ["ens", "hns"] as const) {
  test(
    kind + " alone verifies control and reviews the issued HTTPS origin",
    async ({ page, start }, info) => {
      const f = await start([kind]);
      const ens = kind === "ens";
      const label = ens ? "ENS name" : "Handshake TLD";
      const address = { kind, name: ens ? "sound.eth" : "sound" };
      const entrance = address.name;
      await expect(button(page, "Add Web2 domain")).toHaveCount(0);
      await expect(button(page, ens ? "Add Handshake TLD" : "Add ENS name")).toHaveCount(0);
      await expect(button(page, "Continue")).toBeDisabled();
      await button(page, "Add " + label).click();
      for (const invalid of ens
        ? ["sound", "sound.eth.limo", "a".repeat(60) + ".eth"]
        : ["club.sound", "ab--cd", "a".repeat(64)]) {
        await page.getByLabel(label).fill(invalid);
        await button(page, "Continue").click();
        await expect(page.getByLabel(label)).toHaveAttribute("aria-invalid", "true");
      }
      await page.getByLabel(label).fill(ens ? " SOUND.ETH " : "Sound");
      await button(page, "Continue").click();
      await expect(page.getByText(entrance, { exact: true })).toBeVisible();
      await expect(page.getByText("Connected")).toHaveCount(0);
      await expect(page.getByText("Not verified yet")).toBeVisible();
      await button(page, "Continue").click();
      const revision = f.web2.snapshot().revision;
      f.state.invalidName = ens;
      f.state.dropAllocation = !ens;
      await button(page, "Connect wallet").click();
      if (ens) {
        await expect(page.getByRole("alert")).toContainText("Couldn’t confirm");
        expect(f.attempts).toHaveLength(0);
        expect(f.web2.snapshot().communityAddress).toBeNull();
        f.state.invalidName = false;
        await button(page, "Connect wallet").click();
      } else {
        await expect(page.getByText(/Couldn’t get your web address/)).toBeVisible();
        expect(f.web2.snapshot().selection).toBeNull();
        expect(f.web2.snapshot().communityAddress).toEqual(address);
        await expect(button(page, "Domains")).toHaveCount(0);
        const retained = f.web2.snapshot().revision;
        f.state.dropAllocation = false;
        await page.reload();
        await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
        expect(f.writes.at(-1)).toEqual({ action: "resume-prepare", body: { revision: retained } });
        expect(f.attempts[1]).toEqual(f.attempts[0]);
      }
      await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
      await expect(page.getByText(entrance, { exact: true }).first()).toBeVisible();
      await expect(page.getByText(origin, { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "Open community" })).toHaveCount(0);
      expect(f.writes.filter((w) => w.action.startsWith("dns-"))).toEqual([]);
      const prepares = f.writes.filter((w) => w.action === "prepare");
      expect(prepares).toHaveLength(ens ? 2 : 1);
      expect(prepares[0].body).toEqual({ revision, ...roles, communityAddress: address });
      expect(f.preparations).toHaveLength(1);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      await page.screenshot({ path: info.outputPath(kind + "-approval.png") });
    },
  );
}

async function selectDomain(page: Page) {
  await expect(page.getByText(/Handshake|ENS name/)).toHaveCount(0);
  await button(page, "Add Web2 domain").click();
  await page.getByLabel("Domain").fill("audio.example");
  await button(page, "Continue").click();
  await button(page, "Check").click();
  await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
  await button(page, "Continue").click();
}

test("explicit primary choice reaches prepare and matching DNS proof cannot admit it", async ({ page, start }) => {
  const f = await start([], true);
  const primary = { hostname: "audio.example", hostnameMode: "hns-primary" };
  // Only the fixture supplies the choice. The real prepare handler decides whether to admit it.
  await page.route("**/api/web2/dns-check", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.view.primaryChoice = primary;
    await route.fulfill({ response, json });
  });
  await selectDomain(page);
  const revision = f.web2.snapshot().revision;
  const saved = await readFile(f.journal);
  // Chromium can discard the body as setup handles the refusal. Read it before delivery.
  const prepare = f.local + "/api/web2/prepare";
  let refusal: unknown;
  await page.route(prepare, async (route) => {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    refusal = await response.json();
    await route.fulfill({ response });
  }, { times: 1 });
  const [reply] = await Promise.all([
    page.waitForResponse(prepare),
    button(page, "Connect wallet").click(),
  ]);
  expect(reply.request().method()).toBe("POST");
  expect(reply.request().postDataJSON()).toEqual({ revision, ...roles, ...primary });
  expect(reply.status()).toBe(503);
  expect(refusal).toMatchObject({ code: "hns_primary_trust_unavailable" });
  expect(await readFile(f.journal)).toEqual(saved);
  expect(f.web2.snapshot().selection).toBeNull();
  expect(f.attempts).toHaveLength(0);
  expect(f.preparations).toHaveLength(0);
});

test("DNS-only setup still requires proof and omits communityAddress", async ({ page, start }) => {
  const f = await start([], true);
  await selectDomain(page);
  const revision = f.web2.snapshot().revision;
  await button(page, "Connect wallet").click();
  await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
  expect(f.writes.at(-1)).toEqual({ action: "prepare", body: { revision, ...roles } });
  expect(f.web2.snapshot().selection?.origin).toBe("https://audio.example");
  expect(f.attempts).toHaveLength(0);
});

test("explicitly removing the verified domain allows a named choice and a lost reply resumes the original reservation", async ({
  page,
  start,
}, info) => {
  const f = await start(["ens", "hns"], true);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
  await page.screenshot({ path: info.outputPath("domains.png") });
  await button(page, "Add Web2 domain").click();
  await page.getByLabel("Domain").fill("audio.example");
  await button(page, "Continue").click();
  await button(page, "Check").click();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  await expect(button(page, "Add Handshake TLD")).toHaveCount(0);
  await expect(button(page, "Add ENS name")).toHaveCount(0);
  const challenge = f.web2.snapshot().dns!.challenge!.value;
  await button(page, "Remove domain from setup").click();
  await expect(page.getByText("audio.example")).toHaveCount(0);
  expect(f.web2.snapshot().dns?.selection).toBeNull();
  expect(f.attempts).toHaveLength(0);
  await button(page, "Add Handshake TLD").click();
  await page.getByLabel("Handshake TLD").fill("sound");
  await expect(page.getByText(/club\.sound/)).toBeVisible();
  await button(page, "Continue").click();
  await button(page, "Change sound").click();
  await expect(page.getByLabel("Handshake TLD")).toHaveValue("sound");
  await button(page, "Back").click();
  await button(page, "Add ENS name").click();
  await page.getByLabel("ENS name").fill("Sound.eth");
  await button(page, "Continue").click();
  await expect(page.getByText("sound.eth", { exact: true })).toBeVisible();
  await expect(page.getByText("audio.example")).toHaveCount(0);
  await button(page, "Continue").click();
  const revision = f.web2.snapshot().revision;
  f.state.dropAllocation = true;
  await page.route(
    "**/api/web2/prepare",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await button(page, "Connect wallet").click();
  await expect(page.getByRole("heading", { name: "Setup stopped" })).toBeVisible();
  const retained = f.web2.snapshot().revision;
  f.state.dropAllocation = false;
  await button(page, "Try again").click();
  await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
  expect(f.writes.filter((w) => w.action !== "identity-save")).toEqual([
    { action: "dns-select", body: expect.objectContaining({ hostname: "audio.example" }) },
    { action: "dns-check", body: expect.any(Object) },
    { action: "dns-clear", body: expect.objectContaining({ hostname: "audio.example", challenge }) },
    { action: "prepare", body: { revision, ...roles, communityAddress: { kind: "ens", name: "sound.eth" } } },
    { action: "resume-prepare", body: { revision: retained } },
  ]);
  expect(f.preflightRequests).toEqual([expect.objectContaining({ openerOrigin: f.local })]);
  expect(f.preflights).toEqual([{ signingOrigin, openerOrigin: f.local }]);
  expect(f.attempts[1]).toEqual(f.attempts[0]);
  expect(f.web2.snapshot().selection?.origin).toBe(origin);
});

test("a rejected allocation never enables approval, and an expired proof needs a fresh check", async ({
  page,
  start,
}) => {
  const f = await start(["ens"]);
  await button(page, "Add ENS name").click();
  await page.getByLabel("ENS name").fill("sound.eth");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  f.state.wrongAllocation = true;
  await button(page, "Connect wallet").click();
  await expect(page.getByText(/Your web address couldn’t be confirmed/)).toBeVisible();
  expect(f.web2.snapshot().selection).toBeNull();
  f.state.wrongAllocation = false;
  f.state.now += 61;
  f.state.expired = true;
  await button(page, "Try again").click();
  await expect(page.getByText(/Couldn’t confirm/)).toBeVisible();
  expect(f.attempts).toHaveLength(1);
  expect(f.preparations).toHaveLength(0);
  await expect(button(page, "Approve")).toHaveCount(0);
  await expect(button(page, "Connect wallet")).toHaveCount(0);
  f.state.expired = false;
  await button(page, "Try again").click();
  await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
  expect(f.attempts[1]).toEqual(f.attempts[0]);
  expect(f.writes.filter((w) => w.action === "prepare")).toHaveLength(1);
  expect(f.writes.filter((w) => w.action === "resume-prepare")).toHaveLength(2);
});

test("a conflicting reservation allows a different name without repeating the original", async ({ page, start }) => {
  const f = await start(["ens"]);
  await button(page, "Add ENS name").click();
  await page.getByLabel("ENS name").fill("taken.eth");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  f.state.reserved = true;
  await button(page, "Connect wallet").click();
  await expect(page.getByRole("alert")).toContainText("already reserved");
  await button(page, "Domains").click();
  await button(page, "Change taken.eth").click();
  await page.getByLabel("ENS name").fill("sound.eth");
  await button(page, "Continue").click();
  expect(f.attempts).toHaveLength(1);
  await expect(page.getByText("sound.eth", { exact: true })).toBeVisible();
});

test("a verified domain in another tab displaces a stale ENS draft before reservation", async ({ page, start }) => {
  const f = await start(["ens"], true);
  await button(page, "Add ENS name").click();
  await page.getByLabel("ENS name").fill("sound.eth");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await f.web2.send("dns-select", { name: "Sound club", hostname: "audio.example" });
  await f.web2.send("dns-check", {});
  await button(page, "Connect wallet").click();
  await expect(page.getByRole("alert")).toContainText("A domain was verified in another window");
  await expect(page.getByText("audio.example", { exact: true })).toBeVisible();
  expect(f.attempts).toHaveLength(0);
  expect(f.preparations).toHaveLength(0);
  await button(page, "Continue").click();
  await button(page, "Connect wallet").click();
  await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
  expect(f.web2.snapshot().selection?.origin).toBe("https://audio.example");
  expect(f.attempts).toHaveLength(0);
});

test("a held signing preflight across other-tab domain verification still surfaces the notice without preparing the stale ENS draft", async ({
  page,
  start,
}) => {
  const f = await start(["ens"], true);
  await button(page, "Add ENS name").click();
  await page.getByLabel("ENS name").fill("sound.eth");
  await button(page, "Continue").click();
  let probeEntered!: () => void;
  const probeStarted = new Promise<void>((resolve) => {
    probeEntered = resolve;
  });
  let releaseProbe!: () => void;
  const probeHeld = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  f.setHoldPreflight(async () => {
    probeEntered();
    await probeHeld;
  });
  try {
    await button(page, "Continue").click();
    await probeStarted;
    await expect(button(page, "Connect wallet")).toHaveCount(0);
    await f.web2.send("dns-select", { name: "Sound club", hostname: "audio.example" });
    await f.web2.send("dns-check", {});
    f.setHoldPreflight(undefined);
    releaseProbe();
    await expect(button(page, "Connect wallet")).toBeVisible();
    await expect(page.getByText("Connect to verify control of sound.eth.")).toBeVisible();
    const [prepareResponse] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/web2/prepare")),
      button(page, "Connect wallet").click(),
    ]);
    expect(prepareResponse.status()).toBe(409);
    await expect(page.getByRole("alert")).toContainText("A domain was verified in another window");
    await expect(page.getByText("audio.example", { exact: true })).toBeVisible();
    const refusedPrepares = f.writes.filter((w) => w.action === "prepare");
    expect(refusedPrepares).toHaveLength(1);
    expect(refusedPrepares[0].body).toEqual(
      expect.objectContaining({ communityAddress: { kind: "ens", name: "sound.eth" } }),
    );
    expect(f.attempts).toHaveLength(0);
    expect(f.preparations).toHaveLength(0);
    await button(page, "Continue").click();
    await button(page, "Connect wallet").click();
    await expect(page.getByRole("heading", { name: "Register your community" })).toBeVisible();
    expect(f.web2.snapshot().selection?.origin).toBe("https://audio.example");
    expect(f.attempts).toHaveLength(0);
  } finally {
    f.setHoldPreflight(undefined);
    releaseProbe();
  }
});
