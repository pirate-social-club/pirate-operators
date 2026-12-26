import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommunityError } from "../../../packages/community/common.ts";
import { createWizardServer } from "../server/http.ts";
import type { Web2Setup } from "../server/web2-setup.ts";
import { isWeb2SessionEnded } from "../src/setup/setup-failure.ts";
import {
  confirmsTelegramSave,
  offersTelegramStep,
  opensTelegramFirst,
  telegramSaveError,
  telegramShownError,
} from "../src/setup/telegram-step.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

// Ways the optional Telegram step can fail the operator:
// 1. It asks again after a skip, a connect or a deliberate disconnect, or on a
//    host that has no Telegram setup. A skipped, unfinished bot reopens it.
// 2. A refused save reads "Token saved", or as an ended pairing.
// 3. A lost or cut-off reply reads as saved or as refused, or its request is
//    forgotten, so it can no longer be checked.
// 4. A second token is refused or unanswered while an earlier one is still
//    staged: it reads as the earlier one's saved token, the refusal is hidden,
//    or the retry connects the earlier token instead.
// The browser tests cover the pages, the live-origin refusal and the retries.

test("the Telegram step is offered until a bot connects or the operator skips it", () => {
  const offered = (telegram: Parameters<typeof offersTelegramStep>[0]["telegram"], skipped = false) =>
    offersTelegramStep({ telegram, skipped });
  assert.equal(offered({ state: "disconnected", generation: 0 }), true);
  assert.equal(offered({ state: "pending", generation: 0 }), true);

  assert.equal(offered(null), false);
  assert.equal(offered({ state: "disconnected", generation: 0 }, true), false);
  assert.equal(offered({ state: "connected", generation: 1 }), false);
  assert.equal(offered({ state: "disconnecting", generation: 1 }), false);
  // Disconnected on purpose: the finish page still adds a bot again.
  assert.equal(offered({ state: "disconnected", generation: 1 }), false);
  assert.equal(offered({ state: "pending", generation: 1 }), false);
  // After a return, a previously connected bot was disconnected and is asked for again unless skipped.
  assert.equal(offersTelegramStep({ telegram: { state: "disconnected", generation: 1 }, skipped: false, returned: true }), true);
  assert.equal(offersTelegramStep({ telegram: { state: "pending", generation: 1 }, skipped: false, returned: true }), true);
  assert.equal(offersTelegramStep({ telegram: { state: "disconnected", generation: 1 }, skipped: true, returned: true }), false);
  assert.equal(offersTelegramStep({ telegram: { state: "connected", generation: 2 }, skipped: false, returned: true }), false);
});

test("a live page opens Telegram first for unfinished work the operator has not skipped", () => {
  const opens = (
    telegram: Parameters<typeof opensTelegramFirst>[0]["telegram"],
    { skipped = false, requested = false } = {},
  ) => opensTelegramFirst({ telegram, skipped, requested });
  const none = { state: "disconnected", generation: 0 };
  const unfinished = { state: "pending", generation: 0 };
  assert.equal(opens(none), true);
  assert.equal(opens(unfinished), true);
  // Skipping covers the bot it left unfinished.
  assert.equal(opens(none, { skipped: true }), false);
  assert.equal(opens(unfinished, { skipped: true }), false);
  // A save sent after the skip is still awaiting its answer.
  assert.equal(opens(none, { skipped: true, requested: true }), true);
  assert.equal(opens(unfinished, { skipped: true, requested: true }), true);
  // Work on a community that has had a bot was never part of the skip.
  const replacing = { state: "connected", generation: 1, pendingReplacement: { username: "@harbornightsbot" } };
  assert.equal(opens(replacing, { skipped: true }), true);
  assert.equal(opens({ state: "pending", generation: 2 }, { skipped: true }), true);
  assert.equal(opens({ state: "connected", generation: 1 }), false);
  assert.equal(opens({ state: "disconnected", generation: 1 }), false);
  assert.equal(opens(null, { requested: true }), false);
  // On a returned site, a disconnected prior bot opens first until connected or skipped,
  // while a later replacement on a connected bot still opens after a reload.
  assert.equal(opensTelegramFirst({ telegram: { state: "disconnected", generation: 1 }, skipped: false, requested: false, returned: true }), true);
  assert.equal(opensTelegramFirst({ telegram: { state: "disconnected", generation: 1 }, skipped: true, requested: false, returned: true }), false);
  assert.equal(opensTelegramFirst({ telegram: { state: "pending", generation: 1 }, skipped: true, requested: false, returned: true }), false);
  assert.equal(opensTelegramFirst({ telegram: replacing, skipped: true, requested: false, returned: true }), true);
});

test("a refused Telegram save shows the runner's own error through the real HTTP layer and never an ended pairing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-telegram-step-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let refusal: Error = new CommunityError("web2_telegram_origin_required", 409);
  const web2 = {
    snapshot: () => ({
      schema: "pirate.web2-wizard-view/1",
      revision: 1,
      phase: "running",
      busy: false,
      recipients: [],
    }),
    async send() {
      throw refusal;
    },
    async settled() {},
  } as unknown as Web2Setup;
  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const client = createWeb2WizardClient((input, init) =>
    fetch(`${origin}${String(input)}`, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), Origin: origin },
    }),
  );
  const snapshot = await client.state();
  const botToken = "9121969577:FixtureRefusedBot_0123456789abcdef";
  const refused = async () => {
    const error = await client
      .send("telegram-connect", { botToken, requestId: "a".repeat(32), baseGeneration: 0 }, snapshot)
      .then(() => assert.fail("the save was refused"), (e: unknown) => e);
    assert.equal(isWeb2SessionEnded(error), false);
    const shown = telegramSaveError(error);
    assert.ok(shown);
    assert.ok(!JSON.stringify(shown).includes(botToken));
    return shown;
  };

  // Refused before any effect: the operator enters the token again.
  assert.deepEqual(await refused(), {
    message: "Your community must be live first.",
    code: "web2_telegram_origin_required",
    settled: true,
  });
  refusal = new CommunityError("web2_telegram_generation_changed", 409);
  assert.deepEqual(await refused(), {
    message: "The bot was changed in another tab. Reload and try again.",
    code: "web2_telegram_generation_changed",
    settled: true,
  });
  // A domain refusal that shares the pairing's status stays a Telegram error.
  refusal = new CommunityError("origin_not_admitted", 403);
  assert.equal((await refused()).code, "origin_not_admitted");

  // The runner failed part way: the save may have landed, so it is checked.
  refusal = new Error(`disk failed while writing ${botToken}`);
  const failed = await refused();
  assert.equal(failed.settled, false);
  assert.equal(failed.code, undefined);
  assert.match(failed.message, /^This step didn’t finish\./);
});

test("a lost Telegram reply is neither saved nor refused until it is checked", () => {
  const lost = Error("The reply is unknown. Reload and reconcile the original request before retrying.");
  assert.equal(telegramSaveError(lost), undefined);
  const reply = { busy: false, entered: false, requested: true, confirmed: false, staged: false };
  assert.equal(telegramShownError(reply), "unknown");
  assert.equal(confirmsTelegramSave(reply), true);
  // A token the runner keeps may be an earlier bot's, not this request's.
  const staged = { ...reply, staged: true };
  assert.equal(telegramShownError(staged), "unknown");
  assert.equal(confirmsTelegramSave(staged), true);
  // The runner answered this request, or none is outstanding.
  assert.equal(telegramShownError({ ...staged, confirmed: true }), "unconfirmed");
  assert.equal(telegramShownError({ ...staged, requested: false }), "unconfirmed");
});

test("an incomplete runner reply is never a settled Telegram refusal", async () => {
  const whole = JSON.stringify({ available: true, csrf: "a".repeat(64), view: { revision: 1 } });
  const snapshot = JSON.parse(whole) as Awaited<ReturnType<ReturnType<typeof createWeb2WizardClient>["state"]>>;
  const replied = async (status: number, body: string | null) => {
    const client = createWeb2WizardClient(async () => new Response(body, { status }));
    return client
      .send("telegram-connect", { botToken: "", requestId: "a".repeat(32), baseGeneration: 0 }, snapshot)
      .then(() => assert.fail("the reply was incomplete"), telegramSaveError);
  };
  // A 200 cut off anywhere is a lost reply: the runner may have saved.
  for (const body of [whole.slice(0, -1), whole.slice(0, 10), "", null])
    assert.equal(await replied(200, body), undefined);
  // An error cut off before its code does not say nothing happened.
  const refusal = JSON.stringify({ code: "web2_telegram_generation_changed", error: "Reload and try again." });
  for (const status of [409, 502]) {
    assert.equal((await replied(status, refusal.slice(0, -1)))?.settled, false);
    assert.equal((await replied(status, refusal))?.settled, status === 409);
  }
});

test("a refused second token is shown and retried as entered, not as the earlier staged token", () => {
  const staged = { busy: false, entered: false, requested: false, confirmed: false, staged: true };
  for (const error of ["rejected", "unreachable", "empty", "not-saved"] as const) {
    assert.equal(telegramShownError({ ...staged, error }), error);
    assert.equal(confirmsTelegramSave({ ...staged, error }), false);
  }
  const settled = { message: "Refused.", code: "web2_telegram_input_invalid", settled: true };
  assert.equal(telegramShownError({ ...staged, error: settled }), settled);
  assert.equal(confirmsTelegramSave({ ...staged, error: settled }), false);
  const inUse = { message: "", settled: true, otherWebhook: "other.example" };
  assert.equal(telegramShownError({ ...staged, entered: true, error: inUse }), inUse);
  assert.equal(confirmsTelegramSave({ ...staged, entered: true, error: inUse }), false);
  // An unsettled failure is checked first, with its own error still shown.
  const unsettled = { message: "This step did not complete.", settled: false };
  assert.equal(telegramShownError({ ...staged, requested: true, error: unsettled }), unsettled);
  assert.equal(confirmsTelegramSave({ ...staged, requested: true, error: unsettled }), true);
  // Entering a token always means saving that token.
  assert.equal(confirmsTelegramSave({ ...staged, entered: true }), false);
  assert.equal(telegramShownError({ ...staged, entered: true }), undefined);
});
