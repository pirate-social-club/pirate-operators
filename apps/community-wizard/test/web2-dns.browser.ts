import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// The packaged browser rehearsal for community-owned DNS verification. The
// operator starts with the community name, then saves media storage and
// recovers a lost save reply before any domain exists. With the custom hostname
// they see the exact TXT and A records, exercise a missing and a wrong TXT
// value, retry successfully, and watch a hostname change invalidate the old
// proof, all before any wallet connection or enrollment preparation.
test("operator saves storage with lost-reply recovery, then proves DNS control before enrollment", async ({
  page,
  context,
}) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({ signingOrigin, preVerifyDns: false });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    await expect(heading("Name your community")).toBeVisible();

    // Before anything else: media storage is not reachable until the
    // community has a name.
    await expect(heading("Connect storage")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Storage", exact: true })).toHaveCount(0);

    // The community name first, then storage, then the hostname.
    await page.getByLabel("Community name").fill("Harbor Lights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    // Storage with a lost save reply, still with no enrollment preparation.
    // The reconcile that follows is also lost, so setup stops; a refresh
    // recovers the original save by its retained request id.
    await expect(heading("Connect storage")).toBeVisible();
    const field = page.getByLabel("Filebase key");
    await field.fill("token-alpha");
    f.filebase.accepted.set("token-alpha", 3);
    const probesBefore = f.filebase.calls.length;
    await page.route(
      "**/api/web2/storage-save",
      async (route) => {
        try {
          const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
          expect(response.status()).toBe(200);
        } finally {
          await route.abort("failed");
        }
      },
      { times: 1 },
    );
    // Keep interception active through the state read that follows the
    // second loss. Removing the last route mid-read can stall that GET.
    const reconcileUrl = f.origin + "/api/web2/storage-reconcile";
    let losses = 0;
    await page.route(reconcileUrl, (route) => {
      losses++;
      return route.abort("failed");
    });
    const [save, reconcile] = await Promise.all([
      page.waitForEvent("requestfailed", (request) => request.url() === f.origin + "/api/web2/storage-save"),
      page.waitForEvent("requestfailed", (request) => request.url() === reconcileUrl),
      page.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    const requestId = save.postDataJSON().requestId;
    expect(requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(reconcile.postDataJSON().requestId).toBe(requestId);
    await expect(heading("Setup stopped")).toBeVisible();
    await page.unroute(reconcileUrl);
    expect(losses).toBe(1);
    await expect(page.getByLabel("Filebase key")).toHaveCount(0);
    await expect.poll(async () => {
      const state = await f.state();
      return { generation: state.mediaStorage?.generation, busy: state.busy };
    }).toEqual({ generation: 1, busy: false });
    await page.reload();
    await expect(heading("Domains")).toBeVisible();
    await page.getByRole("button", { name: "Add Web2 domain", exact: true }).click();
    await page.getByLabel("Domain").fill("songs.example.com");
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // The exact TXT challenge and the routing record appear, unverified.
    await expect(heading("Connect your domain")).toBeVisible();
    await expect(page.getByText("Add these records where you manage your domain.", { exact: true })).toBeVisible();
    const first = (await f.state()).dns!.challenge!;
    expect(first.txtName).toBe("_pirate-challenge.songs.example.com");
    expect(first.value).toMatch(/^pirate-verify=[0-9a-f-]{36}$/);
    const txtCard = page.getByRole("region", { name: "TXT record" });
    const aCard = page.getByRole("region", { name: "A record" });
    // Full names as issued: the zone is unknown, so nothing is shortened.
    await expect(txtCard).toContainText("_pirate-challenge.songs.example.com");
    await expect(aCard).toContainText("songs.example.com");
    await expect(txtCard).toContainText(first.value);
    await expect(aCard).toContainText("203.0.113.10");

    // Denied clipboard access must leave the full record available for manual copy.
    await context.grantPermissions([], { origin: f.origin });
    const copyValue = txtCard.getByRole("button", { name: "Copy value", exact: true });
    await copyValue.click();
    await expect(txtCard.getByRole("alert")).toContainText("Copy the value manually");
    await expect(copyValue).toBeEnabled();
    await expect(txtCard).toContainText(first.value);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: f.origin });
    await copyValue.click();
    await expect(txtCard.getByRole("button", { name: "value copied" })).toBeVisible();
    await expect(txtCard.getByRole("alert")).toHaveCount(0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(first.value);

    // A wrong TXT value at the right name reports a mismatch on that record,
    // never a verification.
    f.dnsAnswers.txt.set(first.txtName, ["pirate-verify=previous-code"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(txtCard).toContainText("Doesn’t match");
    await expect(heading("Connect your domain")).toBeVisible();
    expect((await f.state()).dns?.control).toBe("mismatch");

    // Correcting the record verifies the proof and returns to Domains with
    // a tick, but not while the domain leads to another server.
    f.dnsAnswers.txt.set(first.txtName, [first.value]);
    f.dnsAnswers.a.set("songs.example.com", ["203.0.113.99"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(txtCard.getByRole("img", { name: "Found", exact: true })).toBeVisible();
    await expect(aCard).toContainText("Points elsewhere");
    await expect(page.getByText("The marked record points elsewhere. Copy the value again.", { exact: true })).toBeVisible();
    f.dnsAnswers.a.set("songs.example.com", ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Domains")).toBeVisible();
    await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
    expect((await f.state()).dns?.control).toBe("verified");

    // Changing the hostname invalidates the old proof: a fresh code appears
    // and the old hostname's correct value cannot verify the new one.
    await page.getByRole("button", { name: "Change domain songs.example.com", exact: true }).click();
    await expect(heading("Add a domain")).toBeVisible();
    await expect(page.getByLabel("Domain")).toHaveValue("songs.example.com");
    await page.getByLabel("Domain").fill("listen.music.example.com");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect your domain")).toBeVisible();
    const second = (await f.state()).dns!;
    // A host two labels below its zone keeps its full names.
    expect(second.challenge!.txtName).toBe("_pirate-challenge.listen.music.example.com");
    await expect(txtCard.getByText("_pirate-challenge.listen.music.example.com", { exact: true })).toBeVisible();
    await expect(aCard.getByText("listen.music.example.com", { exact: true })).toBeVisible();
    expect(second.control).not.toBe("verified");
    expect(second.challenge!.value).not.toBe(first.value);
    await expect(txtCard).toContainText(second.challenge!.value);
    f.dnsAnswers.txt.set("_pirate-challenge.listen.music.example.com", [first.value]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(txtCard).toContainText("Doesn’t match");
    f.dnsAnswers.txt.set("_pirate-challenge.listen.music.example.com", [second.challenge!.value]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    // A record that is still on its way holds nobody up.
    await expect(aCard).toContainText("Not found yet");
    await page.getByRole("button", { name: "Continue anyway", exact: true }).click();
    await expect(heading("Domains")).toBeVisible();
    await expect(page.getByText("listen.music.example.com", { exact: true })).toBeVisible();

    // Storage and the domain do not reach the wallet: the required Speech step
    // is next, and the step list shows all five steps with Speech current.
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect speech")).toBeVisible();
    const steps = page.getByRole("navigation", { name: "Setup steps" });
    await expect(steps.getByRole("listitem")).toHaveText([/^Name$/, /^Storage$/, /^Domains$/, /^4Speech$/, /^5Approve$/]);
    // The DNS proof survives a refresh unchanged, read back on Domains.
    await page.reload();
    await expect(heading("Connect speech")).toBeVisible();
    await page.getByRole("button", { name: "Domains", exact: true }).click();
    // Not connected while its A record is missing. The row leads back to the records.
    await expect(page.getByText("Not found yet", { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "Connected" })).toHaveCount(0);
    await page.getByRole("button", { name: "Check domain listen.music.example.com", exact: true }).click();
    f.dnsAnswers.a.set("listen.music.example.com", ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Domains")).toBeVisible();
    await expect(page.getByRole("img", { name: "Connected" })).toBeVisible();
    // One provider probe across the entire run: recovery reconciled the
    // original request instead of probing again.
    expect(f.filebase.calls.length).toBe(probesBefore + 1);
    expect(await f.preparationCount()).toBe(0);
    expect(await page.content()).not.toContain("token-alpha");
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("a server set up for one hostname offers it and refuses any other before DNS work", async ({ page, context }) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    signingOrigin: "https://signing.fixture.example",
    preVerifyDns: false,
    serverHostname: "songs.example.com",
  });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.getByLabel("Community name").fill("Harbor Lights");
    await button("Continue").click();
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await button("Save").click();
    await button("Add Web2 domain").click();
    const domain = page.getByLabel("Domain");
    await expect(domain).toHaveValue("songs.example.com");
    await domain.fill("music.example.com");
    await button("Continue").click();
    await expect(page.getByText("This server is set up for songs.example.com. Enter that domain.", { exact: true })).toBeVisible();
    expect((await f.state()).dns?.selection).toBeNull();
    await domain.fill("songs.example.com");
    await button("Continue").click();
    await expect(heading("Connect your domain")).toBeVisible();
    expect((await f.state()).dns?.selection?.hostname).toBe("songs.example.com");
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
