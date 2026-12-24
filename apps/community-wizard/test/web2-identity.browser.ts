import { test, expect } from "@playwright/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2Setup, type Web2SetupInputs } from "../server/web2-setup.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

async function pairedWizard() {
  // Wizard state must live outside the checkout, including in CI.
  const directory = await mkdtemp(join(tmpdir(), "pirate-wizard-identity-"));
  const inputs = await wizardInputs();
  async function open() {
    // Only the unrelated vaults and pairing channel are simulated. Storage
    // already has an accepted key, so its step needs no provider call.
    const check = { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: 1 };
    const stored = {
      status: async () => ({ generation: 1, savedAt: 1, check, observation: { outcome: "ok", checkedAt: 1 } }),
    };
    const empty = { status: async () => null };
    const web2 = await createWeb2Setup(directory, {
      ...inputs,
      dns: await createWeb2DnsSetup({ directory }),
      mediaStorage: stored as unknown as Web2SetupInputs["mediaStorage"],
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
  return { directory, open };
}

test("paired name step saves community images and removes them across restarts", async ({
  page,
}, info) => {
  const { directory, open } = await pairedWizard();
  let runtime = await open();
  const visit = () => page.goto(runtime.origin + "/?setup=linux-web2");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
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
    expect(runtime.web2.snapshot().identity).toBeUndefined();
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual([]);
    await page.screenshot({ path: info.outputPath("desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    await page.screenshot({ path: info.outputPath("phone.png") });
    await button("Continue").click();
    await button("Save").click();
    await expect(button("Add Web2 domain")).toBeVisible();
    const saved = runtime.web2.snapshot().identity!;
    expect(saved.images?.avatar).toBeTruthy();
    expect(saved.images?.cover).toBeTruthy();
    expect(saved.images?.avatar).not.toBe(saved.images?.cover);
    const revision = runtime.web2.snapshot().revision;
    const avatar = Buffer.from(saved.images!.avatar!, "base64");
    const scan = avatar.indexOf(Buffer.from([0xff, 0xda]));
    expect(scan).toBeGreaterThan(0);
    const frame = avatar.indexOf(Buffer.from([0xff, 0xc0]));
    expect(frame).toBeGreaterThan(0);
    const changeByte = (offset: number, value: number) => {
      const modified = Buffer.from(avatar);
      modified[offset] = value;
      return modified.toString("base64");
    };
    const metadata = Buffer.from("\xff\xe2\x00\x10ICC_PROFILE\0\x01\x01", "binary");
    const insert = (at: number, data: Buffer) =>
      Buffer.concat([avatar.subarray(0, at), data, avatar.subarray(at)]).toString("base64");
    for (const images of [
      ...[
        changeByte(frame + 1, 0xc2), // progressive frame
        changeByte(frame + 4, 12), // sample precision
        changeByte(frame + 8, 1), // width 257
        changeByte(scan + 6, 0x22), // missing coding tables
        changeByte(scan + 12, 0), // incomplete spectral range
        insert(2, metadata),
        insert(scan, Buffer.from("\xff\xfe\x00\x04hi", "binary")),
        insert(-2, metadata),
        insert(-2, Buffer.from([0xff, 0xd9, 0x42])),
        insert(-2, Buffer.from([0x42])),
        avatar.subarray(0, -2).toString("base64"),
        // A truncated scan with an intact end marker.
        Buffer.concat([avatar.subarray(0, -8), avatar.subarray(-2)]).toString("base64"),
        Buffer.concat([avatar.subarray(0, scan + 14), avatar.subarray(-2)]).toString("base64"),
      ].map((avatar) => ({ ...saved.images, avatar })),
      { ...saved.images, publish: false },
      { ...saved.images, avatar: "data:text/html,bad" },
      { ...saved.images, cover: "x".repeat(150000) },
    ]) {
      await expect(runtime.web2.send("identity-save", { ...saved, images, revision })).rejects.toThrow();
    }
    expect(runtime.web2.snapshot().revision).toBe(revision);
    await expect(runtime.web2.send("identity-save", { name: saved.name, revision: revision - 1 })).rejects.toThrow();
    await runtime.close();
    runtime = await open();
    await visit();
    await button("Name").click();
    await expect(field).toHaveValue(saved.name);
    await expect(button("Change avatar").locator("img")).toHaveJSProperty("naturalWidth", 256);
    await expect(page.locator("[data-cover-preview]")).toHaveJSProperty("naturalWidth", 1200);
    await expect(page.locator("[data-cover-preview]")).toHaveAttribute(
      "src",
      "data:image/jpeg;base64," + saved.images!.cover,
    );
    await choose("avatar", "green");
    await button("Remove cover").click();
    await button("Continue").click();
    await button("Save").click();
    await button("Add Web2 domain").click();
    await page.getByLabel("Domain").fill("community.example");
    await button("Continue").click();
    await expect(page.getByRole("heading", { name: "Connect your domain" })).toBeVisible();
    await page.reload();
    await button("Name").click();
    await expect(button("Add cover")).toBeVisible();
    expect(runtime.web2.snapshot().identity?.images?.avatar).not.toBe(saved.images!.avatar);
    await button("Remove avatar").click();
    await button("Continue").click();
    await button("Save").click();
    await expect(page.getByRole("heading", { name: "Domains" })).toBeVisible();
    await page.reload();
    await button("Name").click();
    await expect(button("Add avatar")).toBeVisible();
    expect(runtime.web2.snapshot().identity).toEqual({ name: saved.name });
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("canvas headers are removed before preview and upload, and a refused save explains recovery", async ({ page }) => {
  const { directory, open } = await pairedWizard();
  const runtime = await open();
  try {
    await page.goto(runtime.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill("Harbor lights");
    const source = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      const png = canvas.toDataURL().split(",")[1];
      const encode = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
        const url = encode.call(this, type, quality);
        if (type !== "image/jpeg") return url;
        const bytes = atob(url.split(",")[1]);
        // An encoder may write optional segments before or between coding tables.
        const scan = bytes.indexOf("\xff\xda");
        const profile = "\xff\xe2\x50\x10ICC_PROFILE\0\x01\x01" + "x".repeat(20480);
        return (
          "data:image/jpeg;base64," +
          btoa(
            bytes.slice(0, 2) +
              profile +
              bytes.slice(2, scan) +
              "\xff\xe1\x00\x08Exif\0\0\xff\xfe\x00\x04hi" +
              bytes.slice(scan),
          )
        );
      };
      return png;
    });
    await page.getByLabel("Upload avatar").setInputFiles({
      name: "avatar.png",
      mimeType: "image/png",
      buffer: Buffer.from(source, "base64"),
    });
    const preview = page.getByRole("button", { name: "Change avatar" }).locator("img");
    await expect(preview).toHaveJSProperty("naturalWidth", 256);
    const url = await preview.getAttribute("src");
    const bytes = Buffer.from(url!.split(",")[1], "base64");
    expect(bytes.toString("binary")).not.toMatch(/\xff[\xe0-\xef\xfe]/);
    await page.route("**/api/web2/identity-save", async (route) => {
      const data = route.request().postDataJSON();
      expect(data.images.avatar).toBe(bytes.toString("base64"));
      data.images.avatar = bytes.subarray(0, -2).toString("base64");
      await route.continue({ postData: JSON.stringify(data) });
    });
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText(/choose another image or remove/i)).toBeVisible();
    expect(runtime.web2.snapshot().identity).toBeUndefined();
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed canvas export explains the problem and a noisy JPEG can be retried at a smaller size", async ({
  page,
}) => {
  const { directory, open } = await pairedWizard();
  const runtime = await open();
  try {
    await page.goto(runtime.origin + "/?setup=linux-web2");
    await page.getByLabel("Community name").fill("Harbor lights");
    const jpeg = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1200;
      canvas.height = 400;
      const ctx = canvas.getContext("2d")!;
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      let seed = 7;
      for (let i = 0; i < pixels.data.length; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
      }
      ctx.putImageData(pixels, 0, 0);
      const data = canvas.toDataURL("image/jpeg", 0.98).split(",")[1];
      const encode = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = function () {
        HTMLCanvasElement.prototype.toDataURL = encode;
        return "data:image/jpeg;base64," + btoa("\xff\xd8\xff\xe2\xff\xff");
      };
      return data;
    });
    const choose = () =>
      page.getByLabel("Upload cover").setInputFiles({
        name: "noise.jpg",
        mimeType: "image/jpeg",
        buffer: Buffer.from(jpeg, "base64"),
      });
    await choose();
    await expect(page.getByRole("alert")).toContainText("couldn’t prepare");
    await choose();
    const preview = page.locator("[data-cover-preview]");
    await expect(preview).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    const width = await preview.evaluate(async (el: HTMLImageElement) => {
      await el.decode();
      return el.naturalWidth;
    });
    expect(width).toBeGreaterThan(0);
    expect(width).toBeLessThan(1200);
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { name: "Connect storage" })).toBeVisible();
    const cover = runtime.web2.snapshot().identity!.images!.cover!;
    expect(cover.length).toBeLessThanOrEqual(81920);
    expect(cover).not.toBe(jpeg);
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const width of [1280, 390])
  for (const [shape, size] of [
    ["square", [640, 640]],
    ["wide", [900, 300]],
    ["tall", [300, 900]],
  ] as const)
    test(`${shape} avatar fills its circle and images save without a consent step at ${width}px`, async ({
      page,
    }, info) => {
      const { directory, open } = await pairedWizard();
      const runtime = await open();
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      try {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.goto(runtime.origin + "/?setup=linux-web2");
        await page.getByLabel("Community name").fill("Harbor lights");
        // A centered target on contrasting edges shows any offset or stretch.
        const png = await page.evaluate(([w, h]) => {
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "blue";
          ctx.fillRect(0, 0, w, h);
          ctx.fillStyle = "red";
          ctx.beginPath();
          ctx.arc(w / 2, h / 2, Math.min(w, h) / 4, 0, Math.PI * 2);
          ctx.fill();
          return canvas.toDataURL().split(",")[1];
        }, size);
        for (const kind of ["avatar", "cover"]) {
          await page
            .getByLabel("Upload " + kind)
            .setInputFiles({ name: kind + ".png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
          await expect(button("Change " + kind)).toBeVisible();
        }
        const avatar = await button("Change avatar")
          .locator("img")
          .evaluate(async (img: HTMLImageElement) => {
            await img.decode();
            const frame = img.parentElement!;
            const box = (el: Element) => {
              const { x, y, width, height } = el.getBoundingClientRect();
              return { x, y, width, height };
            };
            return {
              natural: [img.naturalWidth, img.naturalHeight],
              image: box(img),
              circle: box(frame),
              button: box(frame.parentElement!),
              border: parseFloat(getComputedStyle(frame).borderTopWidth),
              fit: getComputedStyle(img).objectFit,
            };
          });
        const remove = await button("Remove cover").evaluate((el) => {
          const circle = el.getBoundingClientRect();
          const icon = el.querySelector("svg")!.getBoundingClientRect();
          return {
            size: [circle.width, circle.height],
            icon: [icon.width, icon.height],
            offset: [
              icon.x + icon.width / 2 - circle.x - circle.width / 2,
              icon.y + icon.height / 2 - circle.y - circle.height / 2,
            ],
            padding: getComputedStyle(el).padding,
          };
        });
        await writeFile(info.outputPath("measurements.json"), JSON.stringify({ width, shape, avatar, remove }));
        await page.screenshot({ path: info.outputPath("name.png") });
        expect.soft(avatar.natural[0] / avatar.natural[1]).toBeCloseTo(size[0] / size[1], 1);
        expect.soft(avatar.fit).toBe("cover");
        expect.soft([avatar.circle.width, avatar.circle.height]).toEqual([80, 80]);
        expect.soft(avatar.button).toEqual(avatar.circle);
        const { x, y } = avatar.circle;
        const inner = 80 - 2 * avatar.border;
        expect
          .soft(avatar.image)
          .toEqual({ x: x + avatar.border, y: y + avatar.border, width: inner, height: inner });
        expect.soft(remove.size).toEqual([40, 40]);
        expect.soft(remove.icon).toEqual([20, 20]);
        expect.soft(remove.offset).toEqual([0, 0]);
        await expect(page.getByRole("checkbox")).toHaveCount(0);
        await button("Continue").click();
        await expect(page.getByRole("heading", { name: "Connect storage" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Filebase" })).toHaveAttribute(
          "href",
          "https://console.filebase.com/keys/api",
        );
        const { images } = runtime.web2.snapshot().identity!;
        expect(Object.keys(images!).sort()).toEqual(["avatar", "cover"]);
      } finally {
        await runtime.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
