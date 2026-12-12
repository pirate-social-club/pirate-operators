// Checks every Wizard screen and interactive journey in a built Storybook with the shared layout
// probe at phone width (390x844), at tablet widths (768, 820), on both
// sides of the lg breakpoint (1023 and 1024) and at desktop width (1440).
// Parts are checked once for rendering and accessibility without page geometry.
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
type Entry = { type: string; id: string; title: string; name: string; tags?: string[] };
const index = JSON.parse(await readFile(join(root, "index.json"), "utf8"));
const tiers = { screen: "Screens", flow: "Flows", part: "Parts" } as const;
const stories = (Object.values(index.entries) as Entry[]).filter((story) => story.type === "story");
const pages: Entry[] = [];
const parts: Entry[] = [];
for (const story of stories) {
  const tags = (Object.keys(tiers) as (keyof typeof tiers)[]).filter((tag) => story.tags?.includes(tag));
  if (tags.length !== 1) throw new Error(`${story.id}: expected exactly one of screen, flow or part`);
  const [tier] = tags;
  const prefix = `Wizard/${tiers[tier]}/`;
  if (!story.title.startsWith(prefix) || !story.title.slice(prefix.length).trim())
    throw new Error(`${story.id}: ${tier} story must be under ${prefix}`);
  if (tier === "part") parts.push(story);
  else pages.push(story);
}
if (!pages.length) throw new Error("No wizard screens or flows in the built catalog.");

// Use the same browser observer as the web catalog. The first DOM paint can
// precede a failing play function, so wait for Storybook's final result.
const channelUrl = new URL("../../web/scripts/storybook/audit-channel.mjs", import.meta.url);
const { installAuditChannel } = await import(channelUrl.href);
type Reporter = {
  type: string;
  status: string;
  result?: { passes?: unknown[]; violations?: { id: string }[] };
};
declare global {
  interface Window {
    __PIRATE_STORY_AUDIT__: {
      events: {
        name: string;
        storyId: string;
        payload?: { status?: string; message?: string; reporters?: Reporter[] };
      }[];
      phases: { storyId: string; phase: string }[];
    };
  }
}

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
  // Each viewport has its own browser context and audit channel. Bound concurrency
  // as the installed and preview catalogs share the wizard CI job.
  async function checkSize([label, viewport, rail]: (typeof sizes)[number]) {
    const page = await browser.newPage({ viewport, colorScheme: "dark" });
    await page.addInitScript(installAuditChannel);
    page.on("pageerror", (error) => failures.push(`${label} ${page.url()}: ${error.message}`));
    for (const story of label === "390" ? stories : pages) {
      await page.goto(`${origin}/iframe.html?id=${story.id}&viewMode=story`);
      const finish = await page.waitForFunction((id) => {
        const { events, phases } = window.__PIRATE_STORY_AUDIT__;
        const event = events.find((e) => e.storyId === id);
        if (!event) return false;
        const axe = event.payload?.reporters?.find((r) => r.type === "a11y");
        return {
          name: event.name,
          accessible: axe?.status === "passed" && !!axe.result?.passes?.length,
          violations: axe?.result?.violations?.map((v) => v.id),
          status: event.payload?.status,
          message: event.payload?.message,
          played: phases.some((p) => p.storyId === id && p.phase === "playing"),
        };
      }, story.id, { timeout: 15000 });
      const result = await finish.jsonValue();
      if (!result) throw new Error(`Missing Storybook result for ${story.id}`);
      if (result.name !== "storyFinished" || result.status !== "success" || !result.accessible) {
        const reason = result.message || result.violations?.join(", ") ||
          (result.status === "success" ? "missing passing axe report" : result.status);
        failures.push(`${label} ${story.id}: ${result.name} ${reason}`);
        continue;
      }
      if (story.tags?.includes("flow") && !result.played)
        failures.push(`${label} ${story.id}: flow did not run a play function`);
      if (story.tags?.includes("part")) continue;
      await page.waitForSelector("#storybook-root main", { timeout: 15000 });
      await page.evaluate(() => document.fonts.ready);
      for (const problem of await page.evaluate(setupLayoutProblems, { rail }))
        failures.push(`${label} ${story.title} / ${story.name}: ${problem}`);
    }
    await page.close();
    console.log(`${label}px checked, ${failures.length} cumulative failures`);
  }
  for (let i = 0; i < sizes.length; i += 3) {
    await Promise.all(sizes.slice(i, i + 3).map(checkSize));
  }
} finally {
  await browser.close();
  server.close();
}
console.log(`${pages.length} pages checked at 390, 768, 820, 1023, 1024 and 1440, ${parts.length} parts at 390`);
if (failures.length) {
  console.log(failures.join("\n"));
  process.exitCode = 1;
}
