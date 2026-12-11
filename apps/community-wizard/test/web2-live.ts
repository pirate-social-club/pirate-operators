// Takes a Wizard fixture's community through setup with the runner's own
// actions, so any later signature or install can only come from the page.
import { expect } from "@playwright/test";
import type { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

export type WizardFixture = Awaited<ReturnType<typeof hostedWizardFixture>>;

/** Enrolls; the page then starts at Install. */
export async function enroll(f: WizardFixture) {
  const view = await f.prepare();
  await f.send("authorize", { signature: await f.sign(view.challenge) });
}

export async function goLive(f: WizardFixture) {
  await enroll(f);
  await f.install();
  await f.mine();
  await f.send("reconcile", {});
  const { publishing } = await f.send("publishing-prepare", {
    ownerWallet: f.prepareInput.controller,
    rolesReviewed: true,
  });
  await f.send("publishing-authorize", {
    signature: await f.sign(publishing!.typedData),
    requestDigest: publishing!.requestDigest,
    reviewed: true,
  });
  const live = await f.send("publishing-attach", {});
  expect(live.observation?.state).toBe("running");
  expect(live.publishing?.live).toBe(true);
}
