// Checks every Wizard setup story in a built Storybook with the shared layout
// probe at phone width (390x844), at tablet widths (768, 820), on both
// sides of the lg breakpoint (1023 and 1024) and at desktop width (1440).
// Usage: node test/setup-layout-stories.ts <storybook-static-dir>
// Plain node (type stripping), not tsx: tsx adds __name helpers to the probe
// function, which do not exist in the page it is evaluated in.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium } from "@playwright/test";
import type { AddressInfo } from "node:net";
import { setupLayoutProblems } from "./setup-layout.ts";

const root = process.argv[2];
if (!root) throw new Error("Pass the built Storybook directory.");
const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const server = createServer(async (request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url!, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  try {
    const body = await readFile(join(root, path === "/" ? "index.html" : path));
    response.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const index = JSON.parse(await readFile(join(root, "index.json"), "utf8"));
type Entry = { type: string; id: string; title: string; name: string };
const stories = (Object.values(index.entries) as Entry[]).filter(
  (e) => e.type === "story" && (e.id.startsWith("wizard-setup") || e.id.startsWith("wizard-telegram")),
);
const browser = await chromium.launch();
const failures: string[] = [];
try {
  const sizes = [
    ["390", { width: 390, height: 844 }, false],
    ["768", { width: 768, height: 900 }, false],
    ["820", { width: 820, height: 900 }, false],
    ["1023", { width: 1023, height: 900 }, false],
    ["1024", { width: 1024, height: 900 }, true],
    ["1440", { width: 1440, height: 900 }, true],
  ] as const;
  for (const [label, viewport, rail] of sizes) {
    const page = await browser.newPage({ viewport, colorScheme: "dark" });
    for (const story of stories) {
      await page.goto(`${origin}/iframe.html?id=${story.id}&viewMode=story`);
      await page.waitForSelector("#storybook-root > *", { timeout: 15000 });
      await page.evaluate(() => document.fonts.ready);
      for (const problem of await page.evaluate(setupLayoutProblems, { rail }))
        failures.push(`${label} ${story.title} / ${story.name}: ${problem}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
console.log(`${stories.length} setup stories checked at 390, 768, 820, 1023, 1024 and 1440`);
if (failures.length) {
  console.log(failures.join("\n"));
  process.exitCode = 1;
}
