import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { web2RequestTimeoutMs } from "../../../packages/community-setup/web2-request-timeout.ts";
import { elevenLabsMissingPermission, elevenLabsRefusal } from "../../../test/fixtures/elevenlabs.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { goLive, openSettings } from "./web2-live.ts";

// Replacing the community's ElevenLabs key from the finish page. ElevenLabs is
// simulated; the Wizard server, its encrypted key vault and the page are real.
// Every key is a test key.
// 1. A good key replaces the saved one without a signature, transaction or
//    install, and is the key used from then on.
// 2. A refused key leaves the saved one in use and says what to fix.
// 3. A save the runner has not answered is never called saved because of the
//    earlier key; only checking that same request answers it, also after a
//    reload or a visit to the finish page.
// 4. A saved key that stopped working says so, and says when it works again.

const savedKey = "sk_fixture_speech_preverified";
const newKey = "sk_fixture_speech_replacement";
const badKey = "sk_fixture_speech_mistyped";
const keys = [savedKey, newKey, badKey];
const unconfirmed = "Couldn’t confirm the key was saved.";
const replaceHeading = "Replace ElevenLabs key";

async function wizard(page: Page, context: BrowserContext, { telegram = false } = {}) {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, telegram });
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  const replies: string[] = [];
  /** Every action the page sends, and the request it was about. */
  const sent: Array<{ action: string; requestId?: string }> = [];
  page.on("response", async (response) => {
    if (new URL(response.url()).pathname.startsWith("/api/web2/")) replies.push(await response.text().catch(() => ""));
  });
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "POST" || !path.startsWith("/api/web2/")) return;
    sent.push({ action: path.slice("/api/web2/".length), requestId: request.postDataJSON().requestId });
  });
  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const row = () => page.locator("main").getByText("ElevenLabs", { exact: true }).locator("..");
  return {
    f,
    sent,
    heading,
    button,
    row,
    open: () => page.goto(f.origin + "/?setup=linux-web2"),
    async save(key: string) {
      await page.getByLabel("ElevenLabs key").fill(key);
      await button("Save").click();
    },
    generation: async () => (await f.state()).speechCredential?.generation,
    /** On the key page with this message, and nowhere else. */
    async expectStillReplacing(message: string) {
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      await expect(heading(replaceHeading)).toBeVisible();
      await expect(heading("Your community is live")).toHaveCount(0);
      await expect(heading("Setup session ended")).toHaveCount(0);
    },
    async expectNoKeyShown() {
      const kept = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }, location.href]));
      const seen = [await page.content(), kept, JSON.stringify(await f.state()), ...replies].join("\n");
      for (const key of keys) expect(seen.includes(key)).toBe(false);
    },
    async checkLayout(label: string, screenshot: (name: string) => string) {
      for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(setupLayoutProblems, { rail }), `${label} at ${width}`).toEqual([]);
        await page.screenshot({ path: screenshot(`${label}-${width}.png`), fullPage: true });
      }
      await page.setViewportSize({ width: 1280, height: 720 });
    },
  };
}

test.describe("ElevenLabs key replacement", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("replaces the key from the finish page, and the new key is the one used", async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context, { telegram: true });
    const { f, heading, button } = w;
    try {
      await goLive(f);
      const broadcasts = f.broadcasts();
      const applies = f.applies();
      await w.open();
      await button("Skip").click();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      // Beside Telegram, and only here.
      await expect(button("Add Telegram")).toBeVisible();
      await expect(w.row().getByRole("img", { name: "Connected" })).toBeVisible();
      await w.checkLayout("live", (name) => info.outputPath(name));

      await button(replaceHeading).click();
      await expect(heading(replaceHeading)).toBeVisible();
      const field = page.getByLabel("ElevenLabs key");
      await expect(field).toHaveAttribute("type", "password");
      await expect(field).toHaveValue("");
      await expect(page.getByRole("link", { name: "ElevenLabs" })).toHaveAttribute(
        "href",
        "https://elevenlabs.io/app/developers/api-keys",
      );
      await expect(page.getByRole("navigation", { name: "Setup steps" })).toHaveCount(0);
      await w.checkLayout("replace-key", (name) => info.outputPath(name));

      // Nothing entered is not the saved key entered again.
      await button("Save").click();
      await w.expectStillReplacing("Enter a key.");
      expect(w.sent).toEqual([]);

      f.elevenlabs.accepted.add(newKey);
      await w.save(newKey);
      await expect(heading("Settings")).toBeVisible();
      expect(await w.generation()).toBe(2);
      await w.expectNoKeyShown();

      // A key left in the field is not saved by leaving.
      await button(replaceHeading).click();
      await page.getByLabel("ElevenLabs key").fill(badKey);
      await button("Back").click();
      await button(replaceHeading).click();
      await expect(page.getByLabel("ElevenLabs key")).toHaveValue("");

      const before = f.elevenlabs.calls.length;
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      const used = f.elevenlabs.calls.slice(before).map(({ apiKey }) => apiKey);
      expect(used.length).toBeGreaterThan(0);
      expect(used.every((key) => key === newKey)).toBe(true);

      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(w.row().getByRole("img", { name: "Connected" })).toBeVisible();
      expect(w.sent.map(({ action }) => action)).toEqual(["speech-save", "speech-check"]);
      expect(f.broadcasts()).toBe(broadcasts);
      expect(f.applies()).toBe(applies);
      await w.expectNoKeyShown();
    } finally {
      await f.close();
    }
  });

  test("a refused key says what to fix and leaves the saved key in use", async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    const refuse = (reply?: (path: string) => Response | undefined) =>
      reply ? f.elevenlabs.refusals.set(newKey, reply) : f.elevenlabs.refusals.delete(newKey);
    try {
      await goLive(f);
      await w.open();
      await openSettings(page);
      await button(replaceHeading).click();

      await w.save(badKey);
      await w.expectStillReplacing("That key didn’t work. Copy it again.");
      // The next press saves again. It does not check that save.
      await expect(button("Save")).toBeEnabled();

      f.elevenlabs.accepted.add(newKey);
      refuse((path) => (path === "/v1/forced-alignment" ? elevenLabsMissingPermission("forced_alignment") : undefined));
      await w.save(newKey);
      await w.expectStillReplacing("That key needs Forced Alignment. Turn it on in ElevenLabs.");

      refuse((path) =>
        path === "/v1/user"
          ? elevenLabsMissingPermission("user_read")
          : path === "/v1/forced-alignment"
            ? elevenLabsMissingPermission("forced_alignment")
            : elevenLabsMissingPermission("speech_to_text"),
      );
      await w.save(newKey);
      await w.expectStillReplacing(
        "That key needs Speech to Text, Forced Alignment and User read. Turn them on in ElevenLabs.",
      );
      await w.checkLayout("replace-key-permissions", (name) => info.outputPath(name));

      refuse((path) => (path === "/v1/speech-to-text" ? elevenLabsRefusal(402, "payment_required") : undefined));
      await w.save(newKey);
      await w.expectStillReplacing("Your ElevenLabs account is out of credits.");

      // Trouble at ElevenLabs is not the key's fault.
      refuse((path) => (path === "/v1/speech-to-text" ? new Response(null, { status: 500 }) : undefined));
      await w.save(newKey);
      await w.expectStillReplacing("Couldn’t reach ElevenLabs. Try again.");

      // A refusal that shares the pairing's status is not an ended pairing.
      await page.route(
        "**/api/web2/speech-save",
        (route) =>
          route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({ error: "The service refused this address.", code: "origin_not_admitted" }),
          }),
        { times: 1 },
      );
      await w.save(newKey);
      await w.expectStillReplacing("The service refused this address.");
      await expect(page.locator('[data-error-code="origin_not_admitted"]')).toBeVisible();
      // The next press saves again. It does not check that save.
      await expect(button("Save")).toBeEnabled();

      // Through all of it the saved key is the one in use.
      expect(await w.generation()).toBe(1);
      await w.expectNoKeyShown();
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();

      // A key saved in another tab is not this save's success.
      refuse();
      await button(replaceHeading).click();
      await f.send("speech-save", { apiKey: savedKey, requestId: "d".repeat(32), baseGeneration: 1 });
      await w.save(newKey);
      await w.expectStillReplacing("The key was changed in another tab. Enter it again.");
      expect(await w.generation()).toBe(2);
      await w.save(newKey);
      await expect(heading("Settings")).toBeVisible();
      expect(await w.generation()).toBe(3);
      await w.expectNoKeyShown();
    } finally {
      await f.close();
    }
  });

  test("an unanswered save stays unconfirmed until that same request is checked", async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    const expectUnconfirmed = async () => {
      await w.expectStillReplacing(unconfirmed);
      await expect(button("Save")).toHaveCount(0);
    };
    // Hold the fallback read, and any polls after a busy reply. Only an idle
    // runner may enable the next check.
    const expectPendingRead = async (
      submit: () => Promise<void>,
      reply: "idle" | "busy" | "dropped" | "expired" = "idle",
      refusal?: { code: string; error: string },
    ) => {
      const expectBlocked = async () => {
        if (refusal) {
          await w.expectStillReplacing(refusal.error);
          await expect(page.locator(`[data-error-code="${refusal.code}"]`)).toBeVisible();
          await expect(button("Save")).toHaveCount(0);
          await expect(button("Check again")).toHaveCount(1);
          await expect(page.getByLabel("ElevenLabs key")).toHaveValue("");
          await w.expectNoKeyShown();
        } else await expectUnconfirmed();
        await expect(button("Check again")).toBeDisabled();
      };
      const stateUrl = f.origin + "/api/web2/state";
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let releasePoll!: () => void;
      const polling = new Promise<void>((resolve) => { releasePoll = resolve; });
      let reads = 0;
      await page.route(stateUrl, async (route) => {
        expect(route.request().method()).toBe("GET");
        if (++reads > 1) {
          await polling;
          return route.continue();
        }
        await held;
        if (reply === "dropped") return route.abort("failed");
        if (reply === "expired") {
          return route.fulfill({ status: 403, json: { error: "operator_authorization_required" } });
        }
        if (reply === "busy") {
          // Change only the busy flag on the first response. Polls read the real idle state.
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          const state = await response.json();
          state.view.busy = true;
          return route.fulfill({ response, json: state });
        }
        await route.continue();
      }, reply === "busy" ? {} : { times: 1 });
      try {
        await Promise.all([page.waitForRequest(stateUrl), submit()]);
        await expectBlocked();
        expect(reads).toBe(1);
        if (reply === "busy") {
          release();
          await expect.poll(() => reads).toBeGreaterThan(1);
          await expectBlocked();
        }
      } finally {
        release();
        releasePoll();
      }
    };
    const abortPost = async (action: "speech-save" | "speech-reconcile", submit: () => Promise<void>) => {
      const url = f.origin + "/api/web2/" + action;
      await page.route(url, (route) => route.abort(action === "speech-save" ? "timedout" : "failed"));
      await Promise.all([
        page.waitForEvent("requestfailed", (request) => request.url() === url && request.method() === "POST"),
        submit(),
      ]);
    };
    try {
      await goLive(f);
      f.elevenlabs.accepted.add(newKey);
      await w.open();
      await openSettings(page);
      await button(replaceHeading).click();

      // The save times out before the runner sees it: the key saved during
      // setup is not mistaken for it.
      const timeOutSave = () => abortPost("speech-save", () => w.save(newKey));
      await expectPendingRead(timeOutSave);
      await expect(button("Check again")).toBeEnabled();
      await expectUnconfirmed();
      await page.unroute(f.origin + "/api/web2/speech-save");
      await w.checkLayout("replace-key-unconfirmed", (name) => info.outputPath(name));
      await page.reload();
      await expectUnconfirmed();
      // Leaving the page does not answer the save either.
      await button("Back").click();
      await expect(heading("Settings")).toBeVisible();
      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await button(replaceHeading).click();
      await expectUnconfirmed();
      await button("Check again").click();
      await w.expectStillReplacing("Not saved. Enter the key again.");
      expect(await w.generation()).toBe(1);
      expect(w.sent.map(({ action }) => action)).toEqual(["speech-save", "speech-reconcile"]);
      expect(w.sent[0]!.requestId).toMatch(/^[0-9a-f]{32}$/);
      expect(w.sent[1]!.requestId).toBe(w.sent[0]!.requestId);

      // The runner keeps the key, but its 200 reply is cut off.
      const revision = (await f.state()).revision;
      let interceptedSaveReply = false;
      await page.route(
        "**/api/web2/speech-save",
        async (route) => {
          const reply = await (await route.fetch()).text();
          const { view } = JSON.parse(reply);
          expect(view.outcome.state).toBe("saved");
          expect(view.revision).toBe(revision);
          interceptedSaveReply = true;
          await route.fulfill({ status: 200, contentType: "application/json", body: reply.slice(0, -1) });
        },
        { times: 1 },
      );
      await expectPendingRead(() => w.save(newKey));
      // The Wizard enables Check again after the save and its recovery read.
      // A failed read can settle the UI without a requestfinished event.
      const lostReplyTimeoutMs =
        web2RequestTimeoutMs("POST", "/api/web2/speech-save") +
        web2RequestTimeoutMs("GET", "/api/web2/state");
      await expect(button("Check again")).toBeEnabled({ timeout: lostReplyTimeoutMs });
      expect(interceptedSaveReply).toBe(true);
      await expectUnconfirmed();
      expect(await w.generation()).toBe(2);
      await page.reload();
      await expectUnconfirmed();
      expect((await f.state()).revision).toBe(revision);
      // A check that fails leaves the save to check again.
      const probes = f.elevenlabs.calls.length;
      await expectPendingRead(() => abortPost("speech-reconcile", () => button("Check again").click()), "busy");
      await expect(button("Check again")).toBeEnabled();
      await expectUnconfirmed();
      await page.unroute(f.origin + "/api/web2/state");
      await page.unroute(f.origin + "/api/web2/speech-reconcile");
      expect(f.elevenlabs.calls.length).toBe(probes);
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      expect(f.elevenlabs.calls.length).toBe(probes);
      const [save, ...checks] = w.sent.slice(2);
      expect(checks.map(({ action }) => action)).toEqual(["speech-reconcile", "speech-reconcile"]);
      expect(checks.every(({ requestId }) => requestId === save!.requestId)).toBe(true);
      expect(await w.generation()).toBe(2);

      // Answered, so a reload finishes.
      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await w.expectNoKeyShown();

      // A whole 503 can follow a committed save. Even a coded 403 on the
      // next check cannot answer it. Only the original request can.
      await button(replaceHeading).click();
      const beforeFailure = w.sent.length;
      const unavailable = { code: "speech_credential_unavailable", error: "This server can’t keep an ElevenLabs key." };
      await page.route("**/api/web2/speech-save", async (route) => {
        const response = await route.fetch();
        expect((await response.json()).view.outcome.state).toBe("saved");
        await route.fulfill({ status: 503, json: unavailable });
      }, { times: 1 });
      await expectPendingRead(() => w.save(newKey), "busy", unavailable);
      await expect(button("Check again")).toBeEnabled();
      await w.expectStillReplacing(unavailable.error);
      await page.unroute(f.origin + "/api/web2/state");
      const original = w.sent[beforeFailure]!.requestId;
      expect(original).toMatch(/^[0-9a-f]{32}$/);
      const afterSave = f.elevenlabs.calls.length;
      expect(await w.generation()).toBe(3);
      const denied = { code: "origin_not_admitted", error: "The service refused this address." };
      const refuseCheck = async (reply: "dropped" | "expired") => {
        await page.route("**/api/web2/speech-reconcile", (route) =>
          route.fulfill({ status: 403, json: denied }), { times: 1 });
        await expectPendingRead(() => button("Check again").click(), reply, denied);
      };
      await refuseCheck("dropped");
      await expect(button("Check again")).toBeEnabled();
      await w.expectStillReplacing(denied.error);
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      expect(w.sent.slice(beforeFailure)).toEqual([
        { action: "speech-save", requestId: original },
        { action: "speech-reconcile", requestId: original },
        { action: "speech-reconcile", requestId: original },
      ]);
      expect(f.elevenlabs.calls.length).toBe(afterSave);
      expect(await w.generation()).toBe(3);
      await w.expectNoKeyShown();

      // An expired pairing on the recovery read supersedes the warning.
      await button(replaceHeading).click();
      const beforeExpiry = w.sent.length;
      await expectPendingRead(timeOutSave, "expired");
      await expect(heading("Setup session ended")).toBeVisible();
      await page.unroute(f.origin + "/api/web2/speech-save");
      await expect(button("Check again")).toHaveCount(0);
      await expect(page.getByText(unconfirmed, { exact: true })).toHaveCount(0);
      expect(w.sent.slice(beforeExpiry).map(({ action }) => action)).toEqual(["speech-save"]);
      // Pairing again still finds that pending save. A new session expiry
      // during recovery must also supersede a whole refusal.
      await page.reload();
      await expectUnconfirmed();
      await refuseCheck("expired");
      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText(denied.error, { exact: true })).toHaveCount(0);
      await expect(button("Check again")).toHaveCount(0);
      expect(w.sent.slice(beforeExpiry + 1)).toEqual([
        { action: "speech-reconcile", requestId: w.sent[beforeExpiry]!.requestId },
      ]);
      expect(f.elevenlabs.calls.length).toBe(afterSave);
      expect(await w.generation()).toBe(3);
      await w.expectNoKeyShown();
    } finally {
      await f.close();
    }
  });

  test("a saved key that stopped working says why, also after a reload, until it works again", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    const why = "The saved key needs Speech to Text. Turn it on in ElevenLabs.";
    try {
      await goLive(f);
      await w.open();
      await openSettings(page);
      await expect(w.row().getByRole("img", { name: "Connected" })).toBeVisible();
      f.elevenlabs.refusals.set(savedKey, (path) =>
        path === "/v1/user" ? undefined : path === "/v1/forced-alignment" ? undefined : elevenLabsMissingPermission("speech_to_text"),
      );
      await button(replaceHeading).click();
      await button("Check again").click();
      await w.expectStillReplacing(why);
      await button("Back").click();
      await expect(heading("Settings")).toBeVisible();
      await expect(w.row().getByRole("img", { name: "Connected" })).toHaveCount(0);
      // Only the owner can settle it, so opening setup again shows Settings.
      await page.reload();
      await expect(heading("Settings")).toBeVisible();
      await expect(w.row().getByRole("img", { name: "Connected" })).toHaveCount(0);
      await button(replaceHeading).click();
      await w.expectStillReplacing(why);

      // Turning the permission on is enough: the same key works again.
      f.elevenlabs.refusals.delete(savedKey);
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      await expect(w.row().getByRole("img", { name: "Connected" })).toBeVisible();
      expect(await w.generation()).toBe(1);
      await w.expectNoKeyShown();
    } finally {
      await f.close();
    }
  });
});
