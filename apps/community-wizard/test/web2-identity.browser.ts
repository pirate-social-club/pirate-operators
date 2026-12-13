import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2Setup, type Web2SetupInputs } from "../server/web2-setup.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

test("paired name step saves only approved community images and removes them across restarts", async ({
  page,
}, info) => {
  // Wizard state must live outside the checkout, including in CI.
  const directory = await mkdtemp(join(tmpdir(), "pirate-wizard-identity-"));
  const inputs = await wizardInputs();
  async function open() {
    // Only the unrelated, empty vaults and pairing channel are simulated.
    const empty = { status: async () => null };
    const web2 = await createWeb2Setup(directory, {
      ...inputs,
      dns: await createWeb2DnsSetup({ directory }),
      mediaStorage: empty as Web2SetupInputs["mediaStorage"],
      speechCredential: empty as Web2SetupInputs["speechCredential"],
    });
    const server = createWizardServer(
      undefined,
      fileURLToPath(new URL("../dist", import.meta.url)),
      { infisical: false, cloudflare: false },
      { web2, authorizeWeb2: async () => {} },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No loopback listener");
    const origin = "http://127.0.0.1:" + address.port;
    return { web2, origin, close: () => server[Symbol.asyncDispose]() };
  }
  let runtime = await open();
  const visit = () => page.goto(runtime.origin + "/?setup=linux-web2");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const consent = page.getByRole("checkbox", { name: /public/i });
  const field = page.getByLabel("Community name");
  const choose = async (kind: string, color: string) => {
    const png = await page.evaluate((fill) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 400;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL().split(",")[1];
    }, color);
    await page.getByLabel("Upload " + kind).setInputFiles({
      name: kind + ".png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    });
    await expect(button("Change " + kind)).toBeVisible();
  };
  try {
    await visit();
    await button("Continue").click();
    await expect(page.getByText("Enter a name.", { exact: true })).toBeVisible();
    await field.fill("Harbor lights");
    const refused = await page.request.post(runtime.origin + "/api/web2/identity-save", {
      headers: { origin: runtime.origin },
      data: { name: "Rejected", revision: 0 },
    });
    expect(refused.status()).toBe(403);
    await page.getByLabel("Upload cover").setInputFiles({
      name: "large.png",
      mimeType: "image/png",
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    await expect(page.getByRole("alert")).toHaveText("Choose an image up to 10 MB.");
    await page.getByLabel("Upload avatar").setInputFiles({
      name: "bad.png",
      mimeType: "image/png",
      buffer: Buffer.from("<svg/>"),
    });
    await expect(page.getByRole("alert")).toHaveText("Choose a JPEG, PNG or WebP image.");
    await page.getByLabel("Upload avatar").setInputFiles({
      name: "broken.png",
      mimeType: "image/png",
      buffer: Buffer.from("89504e470d0a1a0a", "hex"),
    });
    await expect(page.getByRole("alert")).toContainText("couldn’t be read");
    await choose("avatar", "red");
    await choose("cover", "blue");
    await expect(button("Continue")).toBeDisabled();
    expect(runtime.web2.snapshot().identity).toBeUndefined();
    await consent.check();
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual([]);
    await page.screenshot({ path: info.outputPath("desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    await page.screenshot({ path: info.outputPath("consent.png") });
    await button("Continue").click();
    await expect(button("Add domain")).toBeVisible();
    const saved = runtime.web2.snapshot().identity!;
    expect(saved.images?.avatar).toBeTruthy();
    expect(saved.images?.cover).toBeTruthy();
    expect(saved.images?.avatar).not.toBe(saved.images?.cover);
    const revision = runtime.web2.snapshot().revision;
    for (const images of [
      { ...saved.images, publish: false },
      { ...saved.images, avatar: "data:text/html,bad" },
      { ...saved.images, cover: "x".repeat(150000) },
    ]) {
      await expect(runtime.web2.send("identity-save", { ...saved, images, revision })).rejects.toThrow();
    }
    await expect(runtime.web2.send("identity-save", { name: saved.name, revision: revision - 1 })).rejects.toThrow();
    await runtime.close();
    runtime = await open();
    await visit();
    await expect(field).toHaveValue(saved.name);
    await expect(button("Change avatar").locator("img")).toHaveJSProperty("naturalWidth", 256);
    await expect(page.locator("[data-cover-preview]")).toHaveJSProperty("naturalWidth", 1200);
    await expect(page.locator("[data-cover-preview]")).toHaveAttribute(
      "src",
      "data:image/jpeg;base64," + saved.images!.cover,
    );
    await choose("avatar", "green");
    await expect(consent).not.toBeChecked();
    await button("Remove cover").click();
    await consent.check();
    await button("Continue").click();
    await button("Add domain").click();
    await page.getByLabel("Domain").fill("community.example");
    await button("Continue").click();
    await expect(page.getByRole("heading", { name: "Connect your domain" })).toBeVisible();
    await page.reload();
    await button("Name").click();
    await expect(button("Add cover")).toBeVisible();
    expect(runtime.web2.snapshot().identity?.images?.avatar).not.toBe(saved.images!.avatar);
    await button("Remove avatar").click();
    await expect(consent).toHaveCount(0);
    await button("Continue").click();
    await expect(page.getByRole("heading", { name: "Addresses" })).toBeVisible();
    await page.reload();
    await button("Name").click();
    await expect(button("Add avatar")).toBeVisible();
    expect(runtime.web2.snapshot().identity).toEqual({ name: saved.name });
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
