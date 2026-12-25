import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

// The packaged browser rehearsal for community media storage: the operator
// enters the token once, the save reply is dropped after the server committed,
// and a plain browser refresh recovers the same generation through the
// retained non-secret request id — one provider probe, no second token entry.
test("operator saves the media token, loses the reply, and recovers the same generation after refresh", async ({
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
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    await context.exposeBinding("wizardFixtureAccount", () => ({
      status: "connected",
      network: "testnet",
      address: f.prepareInput.controller,
    }));
    await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
      const signature = await f.sign(typed);
      return { status: "success", signature };
    });
    await context.route(signingOrigin + "/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
      if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))
        return route.fulfill({ status: 404 });
      await route.fulfill({
        contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
        headers: {
          "referrer-policy": "strict-origin",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
        body: await readFile("apps/community-wizard/dist/" + file),
      });
    });
    const initiateWindow = async (label: string) => {
      const opening = page.waitForEvent("popup");
      await page.getByRole("button", { name: label, exact: true }).click();
      const popup = await opening;
      if (!popup.isClosed()) await popup.waitForEvent("close");
    };
    await context.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        await route.fulfill({ contentType: "text/javascript", body: penpal });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
        </script>`,
      });
    });

    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    await expect(heading("Name your community")).toBeVisible();
    // Storage follows the name, before any domain and enrollment preparation.
    await expect(page.getByLabel("Filebase key")).toHaveCount(0);

    await page.getByLabel("Community name").fill(f.communityName);
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // The storage step: the key field is masked and empty.
    await expect(heading("Connect storage")).toBeVisible();
    const field = page.getByLabel("Filebase key");
    await expect(field).toHaveAttribute("type", "password");
    await expect(field).toHaveValue("");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Enter a key.", { exact: true })).toBeVisible();
    f.filebase.accepted.set("token-alpha", 3);

    // Filebase does not answer: nothing is saved, and the key stays to try again.
    f.filebase.unavailable = true;
    await field.fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Couldn’t reach Filebase. Try again.", { exact: true })).toBeVisible();
    await expect(field).toHaveValue("token-alpha");
    expect((await f.state()).mediaStorage?.state).toBe("empty");
    f.filebase.unavailable = false;
    f.filebase.calls.length = 0;

    // Drop the first save reply after the server has committed, and the
    // reconcile that follows it: the browser never sees the outcome.
    const loseSaveReply = () =>
      page.route(
        "**/api/web2/storage-save",
        async (route) => {
          const fetched = route.fetch();
          void fetched.catch(() => {});
          await fetched;
          await route.abort("failed");
        },
        { times: 1 },
      );
    await loseSaveReply();
    await page.route("**/api/web2/storage-reconcile", (route) => route.abort("failed"), { times: 1 });
    await field.fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Setup stops; the token field is gone, not retained.
    await expect(heading("Setup stopped")).toBeVisible();
    await expect(page.getByLabel("Filebase key")).toHaveCount(0);
    await expect.poll(async () => {
      const state = await f.state();
      return { generation: state.mediaStorage?.generation, busy: state.busy };
    }).toEqual({ generation: 1, busy: false });

    // After a refresh the retained request id recovers the same generation
    // without any new probe or re-entry, and setup moves on to Domains.
    const probesBefore = f.filebase.calls.length;
    await page.reload();
    await expect(heading("Domains")).toBeVisible();
    expect(f.filebase.calls.length).toBe(probesBefore);
    expect(f.filebase.calls.filter((c) => c.path.includes("/pin/ls")).length).toBe(1);
    const state = await f.state();
    expect(state.mediaStorage?.state).toBe("saved");
    expect(state.mediaStorage?.generation).toBe(1);
    expect(state.mediaStorage?.pinCount).toBe(3);
    expect((await page.content()).includes("token-alpha")).toBe(false);

    // A lost replacement reply is reconciled at once, before any refresh:
    // the committed generation appears with no further probe.
    const steps = page.getByRole("navigation", { name: "Setup steps" });
    await steps.getByRole("button", { name: "Storage", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    await page.getByLabel("Filebase key").fill("token-beta");
    f.filebase.accepted.set("token-beta", 5);
    await loseSaveReply();
    const probesBeforeReplacement = f.filebase.calls.filter((c) => c.path.includes("/pin/ls")).length;
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Domains")).toBeVisible();
    expect((await f.state()).mediaStorage?.generation).toBe(2);
    expect(f.filebase.calls.filter((c) => c.path.includes("/pin/ls")).length).toBe(probesBeforeReplacement + 1);

    // A declined replacement says so and writes nothing.
    await steps.getByRole("button", { name: "Storage", exact: true }).click();
    await page.getByLabel("Filebase key").fill("token-refused");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key didn’t work. Copy it again.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Filebase key")).toHaveValue("token-refused");
    expect((await f.state()).mediaStorage?.generation).toBe(2);
    // No domain was selected at any point.
    expect((await f.state()).dns?.selection).toBeNull();
    expect(await f.preparationCount()).toBe(0);
  } finally {
    process.chdir(previous);
    await f.close();
  }
});

for (const gone of [false, true]) test(`after a return a key of another bucket is refused in plain words, and ${gone ? "used if the old storage is gone" : "the right one is saved"}`, async ({ page, context }) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ preVerifyDns: false, returnedRoots: ["bafybeig" + "0".repeat(40)] });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill(f.communityName);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const field = page.getByLabel("Filebase key");
    f.filebase.accepted.set("token-other", 0).set("token-same", 3);
    await field.fill("token-other");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key can’t see your community’s files. Use a key of the same bucket as before. If the old storage is gone, use this one: songs that aren’t posted yet then have to start again.", { exact: true })).toBeVisible();
    await expect(field).toHaveValue("token-other");
    expect((await f.state()).mediaStorage?.state).toBe("empty");
    if (gone) {
      await page.getByRole("button", { name: "Old storage is gone, use this one", exact: true }).click();
      // Asks once more before acting: nothing saved yet, and the question takes focus.
      const confirmHeading = page.getByRole("heading", { level: 1, name: "Use this storage instead?", exact: true });
      await expect(confirmHeading).toBeVisible();
      await expect(confirmHeading).toBeFocused();
      expect((await f.state()).mediaStorage?.state).toBe("empty");
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual([]);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
      // Canceling returns to Connect storage with the entered key intact, restores focus, and saves nothing.
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Connect storage", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Old storage is gone, use this one", exact: true })).toBeFocused();
      await expect(field).toHaveValue("token-other");
      expect((await f.state()).mediaStorage?.state).toBe("empty");
      // Confirming on the second click saves and lists files left behind.
      await page.getByRole("button", { name: "Old storage is gone, use this one", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Use this storage instead?", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Use this storage", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Key saved", exact: true })).toBeVisible();
      await expect(page.getByText("ipfs://bafybeig" + "0".repeat(40), { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
    } else {
      await field.fill("token-same");
      await page.getByRole("button", { name: "Save", exact: true }).click();
    }
    await expect(page.getByRole("heading", { level: 1, name: "Domains", exact: true })).toBeVisible();
    expect((await f.state()).mediaStorage?.state).toBe("saved");
    // Shown once.
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Domains", exact: true })).toBeVisible();
  } finally {
    process.chdir(previous);
    await f.close();
  }
});

test("after a return with a known bucket name, the storage page names that bucket and accepts a key for it", async ({ page, context }) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ preVerifyDns: false, returnedBuckets: ["community-a"] });
  try {
    const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");
    const wrongKey = b64("k1:s1:other-bucket");
    const rightKey = b64("k2:s2:community-a");
    f.filebase.accepted.set(wrongKey, 0).set(rightKey, 0);
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.goto(f.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill(f.communityName);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByText("This site’s files are in the bucket community-a.", { exact: false })).toBeVisible();
    const field = page.getByLabel("Filebase key");
    await field.fill(wrongKey);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("This site’s files are in the bucket community-a. Use a key of that bucket.", { exact: false })).toBeVisible();
    expect((await f.state()).mediaStorage?.state).toBe("empty");
    await field.fill(rightKey);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Domains", exact: true })).toBeVisible();
    expect((await f.state()).mediaStorage?.state).toBe("saved");
  } finally {
    process.chdir(previous);
    await f.close();
  }
});
