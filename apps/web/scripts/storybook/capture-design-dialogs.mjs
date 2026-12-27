// Separate from the normal play checks. Drive only built, synthetic stories
// and stop at the intermediate dialogs their play functions would dismiss.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { chromium, expect } from "@playwright/test";

const { GITHUB_REF, GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, RUNNER_TEMP } = process.env;
assert.equal(GITHUB_REF, "refs/heads/test/design-built-captures-20261227");
assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), GITHUB_SHA);
const output = join(RUNNER_TEMP, "design-dialogs");
await mkdir(output);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const origin = "https://catalog.invalid";
const button = (scope, name) => scope.getByRole("button", { name, exact: true });

async function openStory(page, root, id) {
  // Resolve requests straight from one build. No listener, live APIs or outbound requests.
  const context = page.context();
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || request.method() !== "GET") return route.abort();
    const path = await realpath(join(root, decodeURIComponent(url.pathname))).catch(() => null);
    if (!path?.startsWith(root + sep)) return route.abort();
    return route.fulfill({ path });
  });
  await page.goto(origin + "/iframe.html");
  await page.waitForFunction(() => window.__STORYBOOK_PREVIEW__?.storyStoreValue);
  await page.evaluate(async storyId => {
    const preview = window.__STORYBOOK_PREVIEW__;
    await preview.ready?.();
    const store = preview.storyStoreValue;
    const story = await store.loadStory({ storyId });
    if (story.id !== storyId || !story.playFunction) throw Error("Unexpected story");
    // Only this isolated page uses a manual interaction sequence. Keep the
    // built render, decorators and globals. Never edit the catalog on disk.
    store.loadStory = async selection => {
      if (selection.storyId !== storyId) throw Error("Unexpected story selection");
      return { ...story, playFunction: undefined };
    };
    window.__STORYBOOK_ADDONS_CHANNEL__.emit("setCurrentStory", { storyId, viewMode: "story" });
  }, id);
}

async function trivia(page, state, capture) {
  await button(page, "Dismiss trivia message").click();
  await button(page, "Post options").click();
  await page.getByRole("menuitem", { name: "Check trivia", exact: true }).click();
  const panel = page.getByRole("dialog");
  const check = button(panel, "Check status");
  const title = state === "request" ? "Trivia may not have started" : "Trivia may not have finished";
  await expect(panel.getByText(title, { exact: true })).toBeVisible();
  await expect(check).toBeEnabled();
  await capture(state, panel);
  if (state === "request") return;

  await check.click();
  await expect(panel.getByText("No new questions added", { exact: true })).toBeVisible();
  const link = panel.getByRole("link", { name: "See usage on OpenRouter" });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "https://openrouter.ai/activity");
  await expect(panel.getByRole("link")).toHaveCount(1);
  await expect(panel.getByRole("button")).toHaveCount(1);
  await expect(button(panel, "Close")).toBeVisible();
  await capture("usage", panel);
}

async function disconnect(page, state, capture) {
  const wizard = state === "wizard-disconnect";
  if (wizard) await page.getByRole("button", { name: /OpenRouter.*Not connected/ }).click();
  const field = page.locator('input[type="password"]');
  async function check() {
    await field.fill("fixture-key");
    await button(page, "Check").click();
  }
  if (!wizard) {
    // Management simulates two refusals before the first successful check.
    for (const text of ["OpenRouter didn’t accept this key.", "Couldn’t reach OpenRouter. Paste the key again."]) {
      await check();
      await expect(page.getByText(text, { exact: true })).toBeVisible();
    }
  }
  await check();
  await button(page, "Model, Choose a model").click();
  await page.getByRole("button", { name: /Studio low/ }).click();
  await button(page, "Save").click();
  await expect(page.getByText("Credit at last save")).toBeVisible();
  const limit = page.locator('input[inputmode="decimal"]');
  await limit.fill("1.75");
  await button(page.locator("#storybook-root"), "Disconnect").click();
  const panel = page.getByRole("dialog", { name: "Disconnect OpenRouter?" });
  await expect(button(panel, "Cancel")).toBeFocused();
  await expect(button(panel, "Disconnect")).toBeEnabled();
  await expect(field).toHaveCount(0);
  await expect(page.locator('[aria-label="Ends in -key"]')).toHaveText("••••••••-key");
  await expect(page.getByText("Credit at last save")).toBeVisible();
  await expect(page.locator('[aria-label="Model, Studio low"]')).toBeVisible();
  await expect(limit).toHaveValue("1.75");
  await capture(state, panel);
}

const browser = await chromium.launch();
const images = [];
try {
  for (const [catalog, state, id] of [
    ["apps/web/storybook-static", "request", "community-flows-check-trivia--request"],
    ["apps/web/storybook-static", "result", "community-flows-check-trivia--result"],
    ["apps/web/storybook-static", "management-disconnect", "community-flows-independent-connections--router"],
    ["apps/community-wizard/dist/storybook", "wizard-disconnect", "wizard-flows-independent-connections--key-first"],
  ]) {
    const root = await realpath(catalog);
    const index = await readFile(join(root, "index.json"));
    assert.equal(JSON.parse(index).entries[id]?.type, "story");
    for (const width of [320, 390, 1280]) {
      const height = width === 1280 ? 900 : 844;
      const page = await browser.newPage({ viewport: { width, height }, serviceWorkers: "block" });
      try {
        await openStory(page, root, id);
        const capture = async (name, panel) => {
          await expect(panel).toBeVisible();
          await page.evaluate(async () => {
            await document.fonts.ready;
            await Promise.all([...document.images].filter(image => image.currentSrc).map(image => image.decode()));
          });
          const file = name + "-" + width + ".png";
          const png = await page.screenshot({ animations: "disabled", scale: "css" });
          await writeFile(join(output, file), png, { flag: "wx" });
          const focusInDialog = await panel.evaluate(el => el.contains(document.activeElement));
          images.push({ file, sha256: sha256(png), width, height, catalog, indexSha256: sha256(index), id, focusInDialog });
        };
        const drive = state.endsWith("-disconnect") ? disconnect : trivia;
        await drive(page, state, capture);
      } finally {
        await page.close();
      }
    }
  }
  assert.equal(images.length, 15);
  const manifest = {
    sha: GITHUB_SHA, run: GITHUB_RUN_ID, attempt: GITHUB_RUN_ATTEMPT,
    chromium: browser.version(), images,
  };
  await writeFile(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
} finally {
  await browser.close();
}
