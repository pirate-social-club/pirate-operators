// Checks every Wizard setup story in a built Storybook at phone (390x844)
// and desktop (1440x900) width with the shared layout probe.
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
const stories = (Object.values(index.entries) as Entry[]).filter((e) => e.type === "story" && e.id.startsWith("wizard-setup"));
const browser = await chromium.launch();
const failures: string[] = [];
try {
  const sizes = [["390", { width: 390, height: 844 }, false], ["1440", { width: 1440, height: 900 }, true]] as const;
  for (const [label, viewport, desktop] of sizes) {
    const page = await browser.newPage({ viewport, colorScheme: "dark" });
    for (const story of stories) {
      await page.goto(`${origin}/iframe.html?id=${story.id}&viewMode=story`);
      await page.waitForSelector("#storybook-root > *", { timeout: 15000 });
      await page.evaluate(() => document.fonts.ready);
      for (const problem of await page.evaluate(setupLayoutProblems, { desktop }))
        failures.push(`${label} ${story.title} / ${story.name}: ${problem}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
console.log(`${stories.length} setup stories checked at 390 and 1440`);
if (failures.length) {
  console.log(failures.join("\n"));
  process.exitCode = 1;
}
