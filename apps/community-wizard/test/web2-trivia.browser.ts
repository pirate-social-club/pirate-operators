import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { goLive, openSettings, settingsRow } from "./web2-live.ts";

// Genius and OpenRouter in Settings, over the paired connection. The host's
// port is a stand-in: no key is real and nothing leaves this computer.
const token = "fixture-token-x7Qd";

function connections() {
  const calls: { service: string; page: string; body: Record<string, unknown> }[] = [];
  const saved = { genius: { generation: 0, requestId: null as string | null, saved: null as true | null, ending: undefined as string | undefined } };
  const checks = new Map<string, string>();
  return {
    calls,
    async read(service: "genius" | "openrouter") {
      return service === "genius" ? { ...saved.genius } : { generation: 0, requestId: null, saved: null };
    },
    async act(service: "genius" | "openrouter", page: string, body: Record<string, unknown>) {
      calls.push({ service, page, body });
      if (body.op === "check") {
        checks.set(page, String(body.secret));
        return { state: "ok", checkId: "c".repeat(32) };
      }
      if (body.op === "save")
        saved.genius = { generation: 1, requestId: String(body.requestId), saved: true, ending: checks.get(page)!.slice(-4) };
      if (body.op === "close") checks.delete(page);
      return { state: body.op === "save" ? "connection-saved" : "ok" };
    },
  };
}
async function open(page: Page, context: BrowserContext, trivia?: ReturnType<typeof connections>) {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, telegram: false, trivia });
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  return { f, start: () => page.goto(f.origin + "/?setup=linux-web2") };
}

test.describe("Trivia connections", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("a host without trivia shows no row and refuses the action", async ({ page, context }) => {
    test.setTimeout(120_000);
    const { f, start } = await open(page, context);
    try {
      await goLive(f);
      expect("trivia" in await f.state()).toBe(false);
      const refused = await f.post("trivia-connection", { service: "genius", op: "read" });
      expect([refused.status, refused.body.code]).toEqual([503, "trivia_unavailable"]);
      await start();
      await openSettings(page);
      await expect(page.getByText(/Genius|OpenRouter/)).toHaveCount(0);
    } finally {
      await f.close();
    }
  });

  test("Settings saves Genius alone and never shows the token again", async ({ page, context }) => {
    test.setTimeout(120_000);
    const host = connections();
    const { f, start } = await open(page, context, host);
    const replies: string[] = [];
    page.on("response", async response => {
      if (new URL(response.url()).pathname.startsWith("/api/web2/")) replies.push(await response.text().catch(() => ""));
    });
    try {
      await goLive(f);
      for (const input of [
        { service: "other", op: "read" }, { service: "genius", op: "check", secret: token, page: "short" },
        { service: "genius", op: "read", secret: token },
      ]) expect((await f.post("trivia-connection", input)).status).toBe(400);
      expect(host.calls).toEqual([]);
      const revision = (await f.state()).revision;
      await start();
      await openSettings(page);
      await expect(settingsRow(page, "OpenRouter")).toBeVisible();
      await settingsRow(page, "Genius").click();
      await expect(page.getByText("OpenRouter")).toHaveCount(0);
      for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(setupLayoutProblems, { rail }), `Genius at ${width}`).toEqual([]);
      }
      await page.getByLabel("Client access token").fill(token);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toBeVisible();
      await expect(page.getByText("••••••••x7Qd")).toBeVisible();
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(settingsRow(page, "Genius")).toContainText("Connected");
      await expect(settingsRow(page, "OpenRouter")).toContainText("Not connected");
      expect(host.calls.every(call => call.service === "genius")).toBe(true);
      expect(new Set(host.calls.map(call => call.page)).size).toBe(1);
      expect(host.calls.filter(call => call.body.op === "save")).toHaveLength(1);
      await expect.poll(() => host.calls.at(-1)?.body.op).toBe("close");
      const kept = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
      expect([await page.content(), kept, JSON.stringify(await f.state()), ...replies].join("\n")).not.toContain(token);
      expect((await f.state()).revision).toBe(revision);
    } finally {
      await f.close();
    }
  });
});
