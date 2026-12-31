import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { web2RequestTimeoutMs } from "../../../packages/community-setup/web2-request-timeout.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { elevenLabsMissingPermission, elevenLabsRefusal } from "../../../test/fixtures/elevenlabs.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { routeFirst } from "./route-first.ts";

// Required community ElevenLabs speech key step (pirate-web2-wizard-speech-key-required-20261207):
// setup requires a verified active speech credential after Filebase storage and the address
// before reaching Connect your wallet, preserves requestId recovery across
// reload without re-entering the key, keeps replacements safe on decline, and
// ends the session on 401.
test("setup requires a verified community speech key, recovers a lost reply across reload, and replaces safely", async ({
  page,
  context,
}, info) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({ signingOrigin, preVerifyDns: false, preVerifySpeech: false });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);

    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    await expect(heading("Name your community")).toBeVisible();
    await page.getByLabel("Community name").fill(f.communityName);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    // Storage has no embedded speech section; saving Filebase advances to Domains.
    await expect(heading("Connect storage")).toBeVisible();
    await expect(page.getByLabel("ElevenLabs key")).toHaveCount(0);
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await page.getByRole("button", { name: "Add Web2 domain", exact: true }).click();
    await page.getByLabel("Domain").fill(f.communityHostname);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect your domain")).toBeVisible();
    const challenge = (await f.state()).dns!.challenge!;
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    f.dnsAnswers.a.set(f.communityHostname, ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Domains")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // Required Speech step: five steps in nav, Speech is current, masked required input.
    await expect(heading("Connect speech")).toBeVisible();
    const steps = page.getByRole("navigation", { name: "Setup steps" });
    await expect(steps.getByRole("listitem")).toHaveText([/^Name$/, /^Storage$/, /^Domains$/, /^4Speech$/, /^5Approve$/]);
    const key = page.getByLabel("ElevenLabs key");
    await expect(key).toHaveAttribute("type", "password");
    await expect(key).toHaveAttribute("required", "");

    // Layout check and evidence at desktop and phone widths.
    for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail }), `speech at ${width}`).toEqual([]);
      await page.screenshot({ path: info.outputPath(`speech-step-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Empty, declined, and unreachable keys all block advancing to wallet.
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Enter a key.", { exact: true })).toBeVisible();
    await expect(heading("Connect your wallet")).toHaveCount(0);

    // The runner rejects whitespace before probing. The refusal already
    // answers the save, even if the state read has not returned yet.
    const beforeInvalid = f.elevenlabs.calls.length;
    const stateUrl = f.origin + "/api/web2/state";
    const save = page.getByRole("button", { name: "Save", exact: true });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(stateUrl, async (route) => {
      await held;
      await route.continue();
    }, { times: 1 });
    try {
      await key.fill("invalid fixture");
      await Promise.all([page.waitForRequest(stateUrl), save.click()]);
      await expect(page.getByText("That doesn’t look like an ElevenLabs key. Copy it again.", { exact: true })).toBeVisible();
      await expect(page.locator('[data-error-code="speech_credential_key_invalid"]')).toBeVisible();
      await expect(save).toBeDisabled();
      await expect(key).toHaveValue("invalid fixture");
      expect(await page.evaluate(() => sessionStorage.getItem("pirate.web2-speech-save-request"))).toBeNull();
      expect((await page.content()).includes("invalid fixture")).toBe(false);
    } finally {
      release();
    }
    await expect(save).toBeEnabled();
    await expect(page.locator('[data-error-code="speech_credential_key_invalid"]')).toBeVisible();
    expect(f.elevenlabs.calls.length).toBe(beforeInvalid);
    expect((await f.state()).speechCredential).toEqual({ state: "empty" });

    await key.fill("declined-key");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key didn’t work. Copy it again.", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential).toEqual({ state: "empty" });

    // A key ElevenLabs knows but restricts names every permission to turn on;
    // one without credits says so. Neither is called a wrong key.
    f.elevenlabs.accepted.add("sk_fixture_speech_restricted");
    f.elevenlabs.refusals.set("sk_fixture_speech_restricted", (path) =>
      path === "/v1/single-use-token/realtime_scribe"
        ? elevenLabsMissingPermission("speech_to_text")
        : path === "/v1/forced-alignment"
          ? elevenLabsMissingPermission("forced_alignment")
          : undefined,
    );
    await key.fill("sk_fixture_speech_restricted");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(
      page.getByText("That key needs Speech to Text and Forced Alignment. Turn them on in ElevenLabs.", { exact: true }),
    ).toBeVisible();
    f.elevenlabs.refusals.set("sk_fixture_speech_restricted", (path) =>
      path.startsWith("/v1/speech-to-text") ? elevenLabsRefusal(401, "quota_exceeded") : undefined,
    );
    // The same key is saved again after its permissions are turned on.
    await expect(key).toHaveValue("sk_fixture_speech_restricted");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Your ElevenLabs account is out of credits.", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential).toEqual({ state: "empty" });

    f.elevenlabs.unavailable = true;
    await key.fill("sk_fixture_speech_alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Couldn’t reach ElevenLabs. Try again.", { exact: true })).toBeVisible();
    await expect(key).toHaveValue("sk_fixture_speech_alpha");
    expect((await f.state()).speechCredential).toEqual({ state: "empty" });
    f.elevenlabs.unavailable = false;

    // A lost save reply keeps the non-secret requestId across reload, shows
    // "Check again", and reconciles the saved generation without asking
    // ElevenLabs again.
    f.elevenlabs.accepted.add("sk_fixture_speech_alpha");
    const probesBeforeSave = f.elevenlabs.calls.length;
    let interceptedSaveReply = false;
    await routeFirst(
      page,
      "**/api/web2/speech-save",
      async (route) => {
        const fetched = route.fetch();
        void fetched.catch(() => {});
        expect((await fetched).status()).toBe(200);
        interceptedSaveReply = true;
        await route.abort("failed");
      },
    );
    await key.fill("sk_fixture_speech_alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    // The Wizard enables Check again after the save and its recovery read.
    // A failed read can settle the UI without a requestfinished event.
    const lostReplyTimeoutMs =
      web2RequestTimeoutMs("POST", "/api/web2/speech-save") +
      web2RequestTimeoutMs("GET", "/api/web2/state");
    await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeEnabled({
      timeout: lostReplyTimeoutMs,
    });
    expect(interceptedSaveReply).toBe(true);
    await expect(page.getByText("Couldn’t confirm the key was saved.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
    expect((await f.state()).speechCredential?.generation).toBe(1);
    expect((await page.content()).includes("sk_fixture_speech_alpha")).toBe(false);
    const probes = f.elevenlabs.calls.slice(probesBeforeSave);
    expect(probes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /v1/user",
      "POST /v1/single-use-token/realtime_scribe",
      "POST /v1/speech-to-text?enable_logging=true",
      "POST /v1/forced-alignment",
    ]);

    await page.reload();
    await expect(heading("Connect speech")).toBeVisible();
    await expect(page.getByText("Couldn’t confirm the key was saved.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(heading("Connect your wallet")).toBeVisible();
    expect(f.elevenlabs.calls.length).toBe(probesBeforeSave + probes.length);
    const state = await f.state();
    expect([state.mediaStorage?.generation, state.speechCredential?.generation]).toEqual([1, 1]);

    // Returning to Speech from the step list: declined replacement leaves
    // generation 1 intact; valid replacement commits generation 2.
    await steps.getByRole("button", { name: "Speech", exact: true }).click();
    await expect(heading("Connect speech")).toBeVisible();
    await expect(page.getByLabel("ElevenLabs key")).toHaveValue("");
    await page.getByLabel("ElevenLabs key").fill("declined-replacement");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key didn’t work. Copy it again.", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential?.generation).toBe(1);

    // Navigating back and returning drops any abandoned draft.
    await page.getByLabel("ElevenLabs key").fill("sk_fixture_speech_abandoned");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(heading("Domains")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect your wallet")).toBeVisible();
    await steps.getByRole("button", { name: "Speech", exact: true }).click();
    await expect(page.getByLabel("ElevenLabs key")).toHaveValue("");
    expect((await page.content()).includes("sk_fixture_speech_abandoned")).toBe(false);

    f.elevenlabs.accepted.add("sk_fixture_speech_beta");
    await page.getByLabel("ElevenLabs key").fill("sk_fixture_speech_beta");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Connect your wallet")).toBeVisible();
    expect((await f.state()).speechCredential?.generation).toBe(2);
    expect(await f.preparationCount()).toBe(0);

    // Saved-key provider recheck: revoking generation 2 and clicking "Check again"
    // surfaces the decline; a later unavailable probe keeps generation 2 declined
    // across reload until ElevenLabs accepts it again (or a new key is saved).
    await steps.getByRole("button", { name: "Speech", exact: true }).click();
    await expect(heading("Connect speech")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
    f.elevenlabs.accepted.delete("sk_fixture_speech_beta");
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(page.getByText("ElevenLabs declined the saved key. Enter a new one.", { exact: true })).toBeVisible();

    f.elevenlabs.unavailable = true;
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(page.getByText("Couldn’t reach ElevenLabs. Try again.", { exact: true })).toBeVisible();
    f.elevenlabs.unavailable = false;

    await page.reload();
    await expect(heading("Connect speech")).toBeVisible();
    await expect(page.getByText("ElevenLabs declined the saved key. Enter a new one.", { exact: true })).toBeVisible();

    f.elevenlabs.accepted.add("sk_fixture_speech_beta");
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(heading("Connect your wallet")).toBeVisible();

    // An ended pairing ends the session from a speech action.
    await steps.getByRole("button", { name: "Speech", exact: true }).click();
    await page.route(
      "**/api/web2/speech-save",
      (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "pairing ended" }),
        }),
      { times: 1 },
    );
    await page.getByLabel("ElevenLabs key").fill("sk_fixture_speech_gamma");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Setup session ended")).toBeVisible();
  } finally {
    process.chdir(previous);
    await f.close();
  }
});
