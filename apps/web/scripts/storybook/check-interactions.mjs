// Fast release regressions for shared primitives and the private-review fixture.
// The complete catalog audit and its signed-off review matrix remain separate.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { preview } from "vite";
import { avatarContrast } from "./avatar-contrast.mjs";
import { installAuditChannel } from "./audit-channel.mjs";

const root = resolve(process.argv[2] ?? "storybook-static");
const { entries } = JSON.parse(await readFile(join(root, "index.json"), "utf8"));
const avatarChecks = [
  ["components-data-display-avatar--sizes", 1440],
  ["patterns-engagement-communityavatar--sizes", 1440],
  ["patterns-navigation-appheader--desktop-header", 1440, "Open profile"],
  ["patterns-navigation-mobilefooternav--rtl", 390, "الملف الشخصي"],
  ["patterns-navigation-mobilepageheader--avatar-title", 390, "Open Atlas Gardens"],
  ["patterns-engagement-verticalfeed--mobile", 390, "Profile"],
];
const checks = [
  ...avatarChecks.flatMap(([id, width, button]) =>
    ["light", "dark"].map((theme) => [id, width, undefined, { theme, button }])),

  ["components-overlays-dialog--default", 1440, "Open dialog"],
  ["components-overlays-sheet--default", 390, "Open (right)"],
  ["patterns-overlays-actionmenu--open", 1440, "Song actions"],
  ["patterns-overlays-actionmenu--open-accessibility", 1440],
  ["patterns-navigation-sidebar--default", 390],
  ["shell-parts-navigation--compact-header", 390],
  ["shell-parts-navigation--phone-header", 390],
  ["shell-parts-owner-videos--ready-and-withdraw", 390],
  ["shell-parts-owner-videos--load-failure-recovery", 390],
  ["shell-parts-owner-videos--withdraw-failure-recovery", 1280],
  ["shell-parts-owner-videos--session-expired", 390],
  ["shell-parts-owner-videos--empty", 390],
  ...[
    "community-screens-home-feed--visitor", "community-screens-home-feed--visitor-arabic",
    "components-feedback-pagestates--failed-to-load",
    "live-screens-live-title--every-kind", "live-screens-live-title--arabic",
    "community-flows-song-composer--upload-failed", "community-flows-song-composer--upload-failed-arabic",
  ].flatMap((id) => [[id, 390], [id, 1280]]),
  ["community-flows-song-composer--upload-failed-then-edited", 390],
  ["components-forms-select--interaction", 1440],
  ["components-media-scrubber--default", 1440],
  ["shell-parts-playback-controls--paused", 1440],
  ["shell-flows-nowplayingbar-planned--browsing", 390],
  ["shell-flows-nowplayingbar-planned--playback-failure", 1280],
  ["shell-parts-playback-controls--buffering", 390],
  ["shell-flows-nowplayingbar-planned--community-feed", 320],
  ["dance-flows-private-review--review-with-sharing-choice", 390],
  ["dance-flows-review-queue--saved", 390],
  ["dance-flows-review-queue--saved", 1280],
  ["dance-flows-review-queue--not-saved", 390],
  ["dance-flows-review-queue--recording-failed", 390],
  ["dance-flows-review-queue--left-while-saving", 390],
  ["dance-flows-review-queue--already-reviewed", 390],
  ["community-screens-home-feed--with-songs", 768],
  ["community-screens-song-detail--loading", 1440],
  ["community-screens-song-detail--app-route", 390],
  ["community-flows-check-trivia--request", 390],
  ["community-flows-check-trivia--request", 1280],
  ["community-flows-check-trivia--result", 390],
  ["community-flows-check-trivia--result", 1280],
  ["community-flows-independent-connections--genius", 390],
  ["community-flows-independent-connections--genius", 1280],
  ["community-flows-independent-connections--router", 390],
  ["community-flows-independent-connections--router", 1280],
  ["community-parts-posts--playback-failure", 1440],
  ["community-parts-posts--playback-failure-arabic", 390],
  // Planned discussion and joining use local fixtures.
  ["community-screens-song-detail--signed-in", 390],
  ["community-screens-song-detail--visitor", 390],
  ["community-screens-song-detail--join-check", 1280],
  ["community-flows-sign-in--unavailable", 390],
  ["community-flows-video-post--keep-then-discard", 390],
  ["community-flows-video-post--keep-then-discard", 390, undefined, undefined, "ar"],
  ["community-flows-song-composer--cover-from-audio-file", 390],
  ["community-flows-song-composer--own-cover", 1440],
  ["wallet-screens-portfolio--claim-failure-retry", 390],
  ["wallet-screens-portfolio--claim-expired", 1280],
  ["wallet-screens-portfolio--claim-subject-conflict", 390],
  ["wallet-screens-portfolio--claim-opening-recovery", 390],
  ["wallet-screens-portfolio--refresh-failure-recovery", 390],
  ["wallet-screens-portfolio--refresh-failed-arabic", 390],
  ["wallet-screens-portfolio--unavailable-arabic", 390],
  ["wallet-screens-reward-operator--winners", 1280],
  ["wallet-screens-reward-operator--winners-phone", 390],
  ["wallet-screens-reward-operator--winners-phone-right-to-left", 390],
  ["wallet-parts-human-check--not-opened-phone", 390],
  ["wallet-parts-human-check--start-android", 390],
  ["wallet-parts-human-check--start-phone-arabic", 390],
  ["wallet-parts-human-check--apple-code-computer", 1280],
  ["wallet-parts-human-check--apple-code-computer-arabic", 1280],
  ["wallet-parts-human-check--timed-out-phone-arabic", 390],
  ["wallet-parts-human-check--loading-computer", 1280],
  ["shell-parts-verifysheet-planned--palm-i-phone-with-code-option", 390],
  ["shell-parts-verifysheet-planned--palm-i-phone-showing-code", 390],
  ["shell-parts-verifysheet-planned--palm-i-phone-with-code-option-arabic", 390],
  ["wallet-flows-send--details-and-review", 1280],
  ["wallet-flows-send--review-arabic", 390],
  ["wallet-flows-send--prepare-failure-recovery", 390],
  ["wallet-flows-send--unresolved-network-check", 1280],
  ["wallet-flows-send--authorization-expired", 390],
  ["wallet-flows-send--palm-required", 390],
  ["wallet-flows-send--unavailable-reload", 1280],
  ["live-screens-watch--unavailable", 390],
  ["live-screens-watch--unavailable-recovery", 390],
  ["live-screens-watch--unavailable-arabic", 390],
  ["live-screens-watch--interrupted-arabic", 390],
  ["live-flows-broadcast--mobile-live", 390],
  ["live-flows-broadcast--mobile-ended", 390],
  ["live-flows-broadcast--resume-unavailable", 390],
  ["live-flows-broadcast--capture-unavailable-arabic", 390],
  ["live-flows-broadcast--camera-off-arabic", 390],
  ["live-flows-broadcast--desktop-preview", 1280],
  ["live-flows-broadcast--desktop-live", 1280],
  ["live-flows-broadcast--desktop-ended", 1280],
  ["live-screens-watch--chat", 390],
  ["live-screens-watch--chat-writing", 390],
  ["live-screens-watch--chat-signed-out", 390],
  ["live-screens-watch--chat-arabic", 390],
  ["live-screens-watch--chat-sideways", 568],
  ["live-screens-watch--computer-chat", 1280],
  ["live-flows-broadcast--mobile-chat-writing", 390],
  ["live-flows-broadcast--sideways-chat", 568],
  ["live-flows-broadcast--desktop-chat", 1280],
  ["live-flows-storage-payment--host-shares-link", 390],
  ["live-flows-storage-payment--submitted-after-reload", 390],
  ["live-flows-storage-payment--mined-receipt", 390],
  ["live-flows-storage-payment--reverted-receipt", 390],
  ["live-flows-storage-payment--reserve-waiting-for-price-update", 390],
  ["live-flows-storage-payment--released-order", 390],
];
for (const [id] of checks) assert.equal(entries[id]?.type, "story", "Missing story " + id);

async function verifyOverlay(page, name) {
  const trigger = page.getByRole("button", { name, exact: true });
  const surface = page.getByRole(name === "Song actions" ? "menu" : "dialog");
  const element = await trigger.elementHandle();
  const isInert = () => element.evaluate((el) => Boolean(el.closest("[inert]")));
  await trigger.click();
  await expect(surface).toBeVisible();
  await expect.poll(isInert).toBe(true);
  await expect.poll(() => surface.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(surface).toHaveCount(0);
  await expect.poll(isInert).toBe(false);
  await expect(trigger).toBeFocused();

  // The scrim covers the top-left corner outside this centered dialog.
  if (name !== "Open dialog") return;
  await trigger.click();
  await expect(surface).toBeVisible();
  await expect(surface.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.mouse.move(4, 4);
  await page.mouse.click(4, 4);
  await expect(surface, "outside click").toHaveCount(0);
  await expect.poll(isInert).toBe(false);

  // Open from another focus target, then unmount the library trigger as a
  // responsive layout can do. The focus scope must restore the previous stop.
  await element.evaluate((el) => {
    const previous = document.createElement("button");
    previous.textContent = "Previous focus";
    el.before(previous);
    previous.focus();
    el.click();
  });
  await expect(surface).toBeVisible();
  await expect.poll(() => surface.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await element.evaluate((el) => el.remove());
  await page.keyboard.press("Escape");
  await expect(surface, "Escape after trigger removal").toHaveCount(0);
  await expect(page.getByRole("button", { name: "Previous focus" })).toBeFocused();
}

// The sidebar stays open on tablets. About must leave the full card usable.
async function verifyCommunityLayout(page) {
  const first = page.getByRole("article").first();
  const about = page.getByRole("button", { name: "About", exact: true });
  const song = first.getByRole("link", { name: "Fixture song a" });
  await expect(song).toBeVisible();
  assert(await first.evaluate(card => card.scrollWidth <= card.clientWidth), "Song controls overflow the feed");
  await about.click();
  await expect(first).toBeHidden();
  await expect(page.getByLabel("Community information").getByText("About", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(song).toBeVisible();
  await expect(about).toBeHidden();
  await expect(page.getByLabel("Community information").getByText("About", { exact: true })).toBeVisible();
}

// Starting a different track must leave the same keyboard control ready to pause it.
async function verifySongFocus(page) {
  const bar = page.getByRole("region", { name: "Song player" });
  await expect(bar.getByRole("slider")).toHaveCount(0);
  await page.getByRole("button", { name: /Harbor Lights/ }).click();
  const play = page.getByRole("button", { name: "Play Harbor Lights" });
  const pause = page.getByRole("button", { name: "Pause Harbor Lights" });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const media = "**/player-silence.flac";
  await page.route(media, async route => {
    await held;
    await route.continue();
  });
  try {
    const requested = page.waitForRequest(media);
    await play.press("Enter");
    await requested;
    await expect(pause).toBeFocused();
    await expect(pause).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("Space");
    await expect(play).toBeFocused();
    await expect(play).toHaveAttribute("aria-busy", "false");
  } finally {
    release();
  }
  const audio = page.locator("audio");
  await expect.poll(() => audio.evaluate(el => el.readyState)).toBeGreaterThan(0);
  await expect(audio).toHaveJSProperty("paused", true);
  await play.press("Enter");
  await expect(audio).toHaveJSProperty("paused", false);
  await expect(pause).toBeFocused();
}

async function verifyPlayerRecovery(page) {
  const bar = page.getByRole("region", { name: "Song player" });
  await bar.getByRole("button", { name: /Retry playback/ }).press("Enter");
  const pause = bar.getByRole("button", { name: "Pause Signal at Dawn" });
  await expect(pause).toBeFocused();
  const audio = page.locator("audio");
  await expect.poll(() => audio.evaluate(el => el.currentTime)).toBeGreaterThan(41);
  await pause.press("Space");
  const slider = bar.getByRole("slider");
  const rail = await slider.evaluate(el => el.parentElement.firstElementChild.clientHeight);
  assert(rail > 0, "The visible track must have height inside the hit area");
  await slider.press("Home");
  await slider.press("ArrowRight");
  await expect(audio).toHaveJSProperty("currentTime", 1);
  await expect(audio).toHaveJSProperty("paused", true);
  await bar.getByRole("button", { name: "Play Signal at Dawn" }).click();
  await slider.press("End");
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("main")).toBeFocused();
}

async function verifyVisitorVote(page) {
  const votes = page.getByRole("group", { name: "Votes on Harbor Lights" });
  const up = votes.getByRole("button", { name: "Upvote" });
  const dialog = page.getByRole("dialog");
  await up.click();
  await dialog.getByRole("button", { name: "Scan your palm" }).click();
  await dialog.getByRole("button", { name: "Open Very.org app" }).click();
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(up).toBeFocused();
  await expect(votes).toHaveText("18");
  await up.press("Enter");
  await dialog.getByRole("button", { name: "Scan your palm" }).click();
  await dialog.getByRole("button", { name: "Open Very.org app" }).click();
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(votes).toHaveText("19");
  await up.click();
  await expect(votes).toHaveText("18");
}

async function verifyJoinToReply(page) {
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Scan your palm" }).click();
  await expect.poll(() => dialog.getByRole("img").evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: "Join to comment" })).toBeFocused();
  await page.getByRole("button", { name: "Reply", exact: true }).first().click();
  await dialog.getByRole("button", { name: "Scan your palm" }).click();
  const reply = page.getByRole("textbox", { name: "Add a reply" });
  await expect(reply).toBeFocused();
  await reply.fill("Thanks for listening.");
  await page.getByRole("button", { name: "Send reply" }).click();
  await expect(page.getByText("Thanks for listening.", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("textbox", { name: "Add a comment" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Comments, 4" })).toBeVisible();
}

async function verifySeeking(page) {
  const thumb = page.getByRole("slider", { name: "Track position for Catalog preview" });
  await expect(thumb).toHaveAttribute("aria-valuenow", "30000");
  await thumb.press("ArrowRight");
  await expect(thumb).toHaveAttribute("aria-valuenow", "31000");
  const box = await thumb.boundingBox();
  assert(box, "Missing playback thumb");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => Number(await thumb.getAttribute("aria-valuenow"))).toBeGreaterThan(31000);
  await thumb.press("Home");
  await expect(thumb).toHaveAttribute("aria-valuenow", "0");
}

// A press fails here when anything else lies over the middle of the button.
async function verifySidewaysLive(page, presses) {
  const log = page.getByRole("log", { name: "Chat" });
  await expect(log.locator("[data-live-chat-message]")).toHaveCount(50);
  const press = (name) => page.getByRole("button", { name, exact: true }).click({ timeout: 5000 });
  await presses(press);
  await press("Hide chat");
  await expect(log).toHaveCount(0);
  await press("Show chat");
  await expect(log).toBeVisible();
}

// Of a phone held sideways a keyboard leaves 140 pixels. A host who types can still
// reach every button there, and what was typed stays.
async function verifySidewaysTyping(page) {
  const draft = "Thanks for coming";
  const field = page.locator("input[name=live-chat]");
  await field.fill(draft);
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, value: window.innerHeight - 180 });
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
  const seen = (box) => assert(box && box.y >= 0 && box.y + box.height <= 140, "Under the keyboard: " + JSON.stringify(box));
  const press = async (name) => {
    const button = page.getByRole("button", { name, exact: true });
    seen(await button.boundingBox());
    await button.click({ timeout: 5000 });
  };
  for (const name of ["Turn microphone off", "Turn microphone on"]) {
    await field.focus();
    seen(await field.boundingBox());
    await press(name);
  }
  await field.focus();
  await press("Hide chat");
  await expect(field).toHaveCount(0);
  await press("Show chat");
  await expect(field).toHaveValue(draft);
  await field.focus();
  await press("End live");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(field).toHaveValue(draft);
  await expect(page.locator("[data-live-chat-message]")).toHaveCount(50);
}

const server = await preview({
  configFile: false,
  build: { outDir: root },
  preview: { host: "127.0.0.1", port: 0, open: false },
});
const failures = [];
let browser;
try {
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch();
  for (const [id, width, trigger, avatar, lang] of checks) {
    const page = await browser.newPage({ viewport: { width, height: { 390: 844, 568: 320 }[width] ?? 900 } });
    const label = avatar ? id + " " + avatar.theme : lang ? id + " " + lang : id;
    page.on("pageerror", (error) => failures.push(label + ": " + error.message));
    await page.addInitScript(installAuditChannel);
    await page.route("**/*", (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    try {
      const url = new URL("/iframe.html?viewMode=story&id=" + id, origin);
      const theme = avatar?.theme ?? (id.startsWith("live-flows-broadcast--mobile-") ? "light" : undefined);
      if (theme) url.searchParams.set("globals", "theme:" + theme);
      if (lang) url.searchParams.set("lang", lang);
      await page.goto(url.href);
      const done = await page.waitForFunction((storyId) => {
        const { events, phases } = window.__PIRATE_STORY_AUDIT__;
        const event = events.find((e) => e.storyId === storyId);
        if (!event) return false;
        const axe = event.payload?.reporters?.find((report) => report.type === "a11y");
        return {
          played: phases.some((step) => step.storyId === storyId && step.phase === "playing"),
          success: event.name === "storyFinished" && event.payload?.status === "success",
          accessible: axe?.status === "passed" && Boolean(axe.result?.passes?.length),
          message: event.payload?.message || axe?.result?.violations?.map((v) => v.id).join(", "),
        };
      }, id, { timeout: 20000 });
      const result = await done.jsonValue();
      assert(result.played && result.success && result.accessible, JSON.stringify(result));
      if (theme) await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      if (avatar) {
        if (avatar.button) {
          await expect(page.getByRole("button", { name: avatar.button, exact: true })).toBeVisible();
        }
        const ratios = await page.evaluate(avatarContrast);
        assert(ratios.length && Math.min(...ratios) >= 4.5, "Avatar contrast " + JSON.stringify(ratios));
      }
      if (trigger) await verifyOverlay(page, trigger);
      if (id === "community-screens-home-feed--with-songs") await verifyCommunityLayout(page);
      if (id === "community-screens-song-detail--visitor") await verifyVisitorVote(page);
      if (id === "community-screens-song-detail--join-check") await verifyJoinToReply(page);
      if (id === "shell-parts-playback-controls--paused") await verifySeeking(page);
      if (id === "shell-flows-nowplayingbar-planned--browsing") await verifySongFocus(page);
      if (id === "shell-flows-nowplayingbar-planned--playback-failure") await verifyPlayerRecovery(page);
      if (id === "live-screens-watch--chat-sideways") await verifySidewaysLive(page, async (press) => {
        await press("Tap for sound");
        await expect(page.locator("video")).toHaveJSProperty("muted", false);
      });
      if (id === "live-flows-broadcast--sideways-chat") {
        await verifySidewaysLive(page, async (press) => {
          await press("Turn microphone off");
          await press("Turn microphone on");
        });
        await verifySidewaysTyping(page);
      }
      if (id.endsWith("-arabic")) {
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
        );
        assert(!overflow, "Arabic RTL story overflows horizontally: " + id);
      }
      console.log("Passed", label);
    } catch (error) {
      failures.push(label + ": " + error.message);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
if (failures.length) throw new Error(failures.join("\n"));
