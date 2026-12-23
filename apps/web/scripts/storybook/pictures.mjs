// Pictures of the stories listed for the 15 boards, and whether each one reached its screen.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { preview } from "vite";
import { installAuditChannel } from "./audit-channel.mjs";
const [build, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const IDS = new Set("1RS-0 21W-0 2BN-0 40D-0 4BS-0 9JX-0 A27-0 BT5-0 ATU-0 D9Q-0 DO4-0 E6Y-0 a1YJ0 a20C6 a20LV a1JRE a1U1S a21VA".split(" "));
const boards = JSON.parse(readFileSync("scripts/storybook/paper-boards.json", "utf8")).boards.filter((b) => IDS.has(b.id));
if (boards.length !== 18) throw new Error("expected 18 boards");
const { entries } = JSON.parse(readFileSync(build + "/index.json", "utf8"));
const byName = new Map(Object.values(entries).filter((e) => e.type === "story").map((e) => [e.title + "#" + (e.exportName ?? ""), e.id]));
const dash = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const idOf = (s) => { const at = s.lastIndexOf("#"); return byName.get(s) ?? dash(s.slice(0, at)) + "--" + dash(s.slice(at + 1)); };
const WANTED = /^Community\/Flows\/Management#(PaymentUncertain|StillChecking|CheckStopped|Cancelling|OneAtATimeUnclear|FinishPayment|OpenPayment.*|BuyTickets|PayWinners)/;
const jobs = [...new Set(boards.flatMap((b) => b.stories))].filter((s) => WANTED.test(s)).flatMap((s) => [["phone", 390, 844], ["computer", 1280, 900]].map((v) => [idOf(s), ...v]));
if (!jobs.length) throw new Error("no stories");
const server = await preview({ build: { outDir: build }, preview: { host: "127.0.0.1", port: 6190, strictPort: true } });
const browser = await chromium.launch();
const failed = [], a11y = [];
async function lane() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const [id, view, width, height] = job;
    if (!entries[id]) { failed.push(id + " is not in the build"); continue; }
    const page = await browser.newPage({ viewport: { width, height } });
    await page.addInitScript(installAuditChannel);
    try {
      await page.goto("http://127.0.0.1:6190/iframe.html?viewMode=story&id=" + id + "&globals=theme:dark");
      await page.waitForSelector("#storybook-root > *", { state: "attached", timeout: 30000 });
      await page.waitForFunction(() => globalThis.__PIRATE_STORY_AUDIT__?.events.some((e) => e.name === "storyFinished" || /Threw|Errored|unhandled/.test(e.name)), null, { timeout: 45000 });
      await page.waitForTimeout(1500);
      const bad = await page.evaluate(() => globalThis.__PIRATE_STORY_AUDIT__.events.filter((e) => /Threw|Errored|unhandled/.test(e.name)).map((e) => e.name + " " + JSON.stringify(e.payload).slice(0, 400)));
      const rules = await page.evaluate(() => globalThis.__PIRATE_STORY_AUDIT__.events.filter((e) => e.name === "storyFinished").flatMap((e) => e.payload?.reporters ?? []).filter((r) => r.type === "a11y").flatMap((r) => (r.result?.violations ?? []).map((v) => v.id + " [" + v.nodes.slice(0, 2).map((n) => String(n.target) + " " + n.html.slice(0, 120)).join(" ; ") + "]")));
      for (const rule of rules) a11y.push(id + " " + view + ": " + rule);
      if (bad.length) failed.push(id + " " + view + ": " + bad[0]);
      if (await page.evaluate(() => document.body.classList.contains("sb-show-errordisplay")))
        failed.push(id + " " + view + ": " + (await page.locator("#error-message").innerText()).slice(0, 300));
      await page.screenshot({ path: out + "/" + id + "." + view + ".png" });
      if (id.endsWith("--choose-start")) {
        const track = page.getByRole("slider", { name: "Where the song starts" });
        const box = await track.boundingBox(), y = box.y + box.height / 2, x = box.x + box.width / 2;
        const before = await track.getAttribute("aria-valuenow");
        await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - box.width * 0.36, y, { steps: 8 }); await page.mouse.up();
        await page.mouse.move(x + 60, y);
        const after = await track.getAttribute("aria-valuenow");
        console.log(id, view, "drag", before, "->", after, "shape", await track.getAttribute("data-song-track"));
        if (Number(after) - Number(before) !== 15) failed.push(id + " " + view + ": a drag of one bracket moved " + before + " to " + after);
        await page.screenshot({ path: out + "/" + id + "." + view + ".dragged.png" });
      }
    } catch (error) { failed.push(id + " " + view + ": " + String(error).slice(0, 300)); }
    finally { await page.close(); }
  }
}
await Promise.all([lane(), lane(), lane(), lane()]);
await browser.close(); await server.close();
writeFileSync(out + "/a11y.txt", a11y.join("\n"));
writeFileSync(out + "/failed.txt", failed.join("\n"));
console.log(failed.length ? failed.join("\n") : "every story reached its screen");
process.exit(failed.length ? 1 : 0);
