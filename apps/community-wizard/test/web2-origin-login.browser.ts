import { expect, test, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planDocument } from "../../../packages/community/hosted-enrollment.ts";
import { createHostedEnrollmentClient } from "../../../packages/community-setup/hosted-enrollment-client.ts";
import { roles } from "../../../test/fixtures/web2-hosted-origin.ts";
import { hostname, walletSwitchFixture } from "../../../test/fixtures/web2-wallet-switch.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { createWeb2Journal } from "../server/web2-journal.ts";
import { prepareWeb2WizardRegistration } from "../server/web2-publishing-setup.ts";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
// Only a journal changed by hand can hold this one. Every name that a Wizard could
// save together with a prepared request can now be named in a sign-in text.
const unsupported = "site.hnstest-";

// Recreate an older Wizard's unsigned journal using the real plan and a
// simulated registrar. Current selection refuses this domain before saving.
async function reopen(phase: "empty" | "prepared" | "unknown", after: (cleanup: () => Promise<void>) => void, pinned = false) {
  const f = await walletSwitchFixture({ after });
  const path = join(f.directory, "web2-dns-original.json");
  await writeFile(path, (await readFile(path, "utf8")).replaceAll(hostname, unsupported));
  const dns = await createWeb2DnsSetup({ directory: f.directory, ...(pinned ? { hostname: unsupported } : {}) });
  if (phase !== "empty") await saveRequest(f, phase === "unknown");
  const setup = await f.open({
    dns, installation: { ...f.inputs.installation!, stateWriterConflicts: async () => [] },
  });
  return { setup, url: (await f.serve(setup, dist)) + "/?setup=linux-web2", read: f.read };
}

async function saveRequest(f: Awaited<ReturnType<typeof walletSwitchFixture>>, interrupted: boolean) {
  const { policy, configuration, deployment, hostInstallationId, transport, clock } = f.inputs;
  const { journal, save } = await createWeb2Journal(f.directory, policy, hostInstallationId, clock!);
  const request = {
    name: journal.identity!.name, origin: "https://" + unsupported,
    controller: roles.controller, publisher: roles.publisher,
  };
  const prepared = await prepareWeb2WizardRegistration(policy, configuration, deployment, request);
  journal.request = request;
  journal.plan = planDocument(prepared.plan);
  journal.deployment = prepared.deployment;
  journal.phase = interrupted ? "unknown" : "prepared";
  if (interrupted) journal.pending = "prepare";
  else journal.prepared = await createHostedEnrollmentClient(policy, transport, clock).prepare(prepared.plan);
  journal.revision++;
  await save();
}

async function correctAfterReload(page: Page, f: Awaited<ReturnType<typeof reopen>>) {
  const saved = await f.read();
  const proof = f.setup.snapshot().dns;
  expect(saved.request).toBeNull();
  expect(proof?.verifiedHostname).toBe(unsupported);
  const posts: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST") posts.push(new URL(r.url()).pathname); });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.reload();
  await expect(page.locator('[data-error-code="web2_sign_in_origin_unsupported"]')).toBeVisible();
  await expect(button("Connect wallet")).toHaveCount(0);
  await expect(button("Approve")).toHaveCount(0);
  await expect(button("Back")).toBeVisible();
  await button("Back").click();
  await expect(page.getByRole("heading", { name: "Domains", exact: true })).toBeVisible();
  await button("Change domain " + unsupported).click();
  await expect(page.getByLabel("Domain")).toHaveValue(unsupported);
  expect(f.setup.snapshot().dns).toEqual(proof);
  expect(posts).toEqual(["/api/web2/signing-preflight"]);
  await page.getByLabel("Domain").fill(hostname);
  await button("Continue").click();
  await expect(page.getByRole("heading", { name: "Connect your domain" })).toBeVisible();
  expect(f.setup.snapshot().dns?.selection?.hostname).toBe(hostname);
  expect(f.setup.snapshot().dns?.control).toBe("pending");
  expect(f.setup.snapshot().dns?.challenge?.value).not.toBe(proof?.challenge?.value);
  expect(await f.read()).toEqual(saved);
  expect(posts).toEqual(["/api/web2/signing-preflight", "/api/web2/dns-select"]);
}

for (const [phase, pinned] of [["empty", false], ["empty", true], ["prepared", true]] as const) {
  test(`a verified incompatible domain (${phase}) ${pinned ? "needs administrator correction" : "can be changed on reload"}`, async ({ page }) => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const f = await reopen(phase, (cleanup) => cleanups.unshift(cleanup), pinned);
      const original = await f.read();
      const proof = f.setup.snapshot().dns;
      await page.goto(f.url);
      const refusal = page.locator('[data-error-code="web2_sign_in_origin_unsupported"]');
      await expect(refusal).toBeVisible();
      if (!pinned) return await correctAfterReload(page, f);
      await page.reload();
      await expect(refusal).toContainText("Ask the administrator to change the domain configured for this server.");
      await expect(page.getByRole("button", { name: /^(Back|Connect wallet|Approve)$/ })).toHaveCount(0);
      expect(f.setup.snapshot().dns).toEqual(proof);
      expect(await f.read()).toEqual(original);
    } finally {
      for (const cleanup of cleanups) await cleanup();
    }
  });
}

for (const interrupted of [false, true]) {
  test(`an incompatible saved domain ${interrupted ? "keeps uncertain preparation" : "can go back before approval"}`, async ({ page }) => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const f = await reopen(interrupted ? "unknown" : "prepared", (cleanup) => cleanups.unshift(cleanup));
      const original = await f.read();
      const proof = f.setup.snapshot().dns;
      expect(f.setup.snapshot().walletChangeAvailable).toBe(!interrupted);
      const posts: string[] = [];
      page.on("request", (r) => { if (r.method() === "POST") posts.push(new URL(r.url()).pathname); });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await page.goto(f.url);
      await expect(page.locator('[data-error-code="web2_sign_in_origin_unsupported"]')).toBeVisible();
      await expect(button("Approve")).toHaveCount(0);
      expect(posts).toEqual(["/api/web2/signing-preflight"]);
      expect(await f.read()).toEqual(original);
      if (interrupted) {
        await expect(button("Back")).toHaveCount(0);
        return;
      }
      await expect(button("Back")).toBeVisible();
      // A stale tab cannot clear a newer choice or retry with a newer revision.
      await page.route("**/api/web2/selection-clear", (route) =>
        route.continue({ postData: JSON.stringify({ revision: original.revision - 1 }) }), { times: 1 });
      await button("Back").click();
      await expect(page.locator('[data-error-code="web2_revision_changed"]')).toBeVisible();
      await expect(button("Back")).toHaveCount(0);
      expect(await f.read()).toEqual(original);
      await page.reload();
      await button("Back").click();
      await expect(page.getByRole("heading", { name: "Domains", exact: true })).toBeVisible();
      expect(f.setup.snapshot().selection).toBeNull();
      expect(f.setup.snapshot().dns).toEqual(proof);
      expect((await f.read()).identity).toEqual(original.identity);
      expect((await f.read()).revision).toBe(original.revision + 1);
      expect(posts).toEqual(["/api/web2/signing-preflight", "/api/web2/selection-clear",
        "/api/web2/signing-preflight", "/api/web2/selection-clear"]);
      await correctAfterReload(page, f);
    } finally {
      for (const cleanup of cleanups) await cleanup();
    }
  });
}
