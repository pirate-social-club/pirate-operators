import assert from "node:assert/strict";
import test from "node:test";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// The first publishing grant ends while the community runs. New approvals and
// posts check that window themselves. Ways this can fail: the owner loses the
// posting wallet, cannot connect Telegram, cannot give Approval 4, or an
// approval that was never attached counts as finished.
test("a community that is live keeps its settings after the first publishing grant ends", async () => {
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true });
  const now = Date.now;
  try {
    const { challenge } = await f.prepare();
    await f.send("authorize", { signature: await f.sign(challenge) });
    await f.install();
    await f.mine();
    await f.send("reconcile", {});
    const { publishing } = await f.send("publishing-prepare", {
      ownerWallet: f.prepareInput.controller,
      rolesReviewed: true,
    });
    const connect = () =>
      f.post("telegram-connect", { botToken: "9121969577:FixtureExpiredGrant_0123456789abcdefg", requestId: "e".repeat(32), baseGeneration: 0 });
    const ended = () => { Date.now = () => now() + 2 * 3_600_000; };

    // Not attached: the window still decides.
    ended();
    assert.equal((await connect()).body.code, "web2_telegram_origin_required");
    assert.equal((await f.state()).postingWallet, undefined);
    Date.now = now;

    await f.send("publishing-authorize", {
      signature: await f.sign(publishing!.typedData),
      requestDigest: publishing!.requestDigest,
      reviewed: true,
    });
    await f.send("publishing-attach", {});
    ended();
    const view = await f.state();
    assert.equal(view.publishing!.attached, true);
    assert.equal(view.publishing!.live, false);
    assert.equal(view.postingWallet?.address, view.selection!.publisher);
    // This fixture has no activities, so the step after the gate refuses.
    assert.notEqual((await f.post("activation-prepare", {})).body.code, "web2_publishing_attachment_required");
    f.telegram.bots.set("9121969577:FixtureExpiredGrant_0123456789abcdefg", { id: "9121969577", username: "harborlightsbot" });
    assert.equal((await connect()).status, 200);
    assert.equal((await f.state()).telegram?.state, "connected");
  } finally {
    Date.now = now;
    await f.close();
  }
});
