// Takes a Wizard fixture's community through setup with the runner's own
// actions, so any later signature or install can only come from the page.
import { expect, type Page } from "@playwright/test";
import type { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import type { Web2WizardView } from "../server/web2-setup.ts";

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

/** From the finished page to the rows behind its Settings button. */
export async function openSettings(page: Page) {
  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
  await expect(heading("Your community is live")).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(heading("Settings")).toBeVisible();
}

/** A row of Settings. Its button reads as the name, then the kind and the value. */
export const settingsRow = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp(`^${name.replace(/[.]/g, "\\.")}`) });

/** A finished site, as the host reports it. */
export function liveView(part: Partial<Web2WizardView> = {}): Web2WizardView {
  const origin = "https://songs.example.com";
  return {
    schema: "pirate.web2-wizard-view/1",
    revision: 1,
    phase: "running",
    busy: false,
    walletChangeAvailable: false,
    signingOrigin: origin,
    serverPublisher: null,
    publishing: { authorized: true, attached: true, live: true, pending: false, challenge: null, renewal: null } as unknown as Web2WizardView["publishing"],
    activation: null,
    mediaStorage: null,
    speechCredential: null,
    telegram: null,
    dns: null,
    ensMirror: null,
    handshake: null,
    communityAddress: null,
    supportedCommunityAddresses: [],
    notice: "Test",
    policy: {
      chainId: 6343,
      serviceOrigin: origin,
      admissionPolicy: { version: "1", sha256: "a".repeat(64) },
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    },
    selection: {
      name: "Harbor Lights",
      origin,
      controller: "0x4444444444444444444444444444444444444444",
      publisher: "0x5555555555555555555555555555555555555555",
      communityId: `0x${"ab".repeat(32)}`,
      installationId: `0x${"ef".repeat(32)}`,
      configurationUri: "ipfs://test",
    },
    challenge: null,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } as unknown as Web2WizardView["enrollment"],
    enrollmentStep: "registered",
    controllerAuthorized: true,
    approvalExpired: false,
    registrationRetryRequired: false,
    installationUnconfirmed: false,
    fundingAvailable: false,
    fundingAuthorized: false,
    recipients: [],
    installationAvailable: true,
    installPlan: null,
    installationApproved: true,
    installationChallenge: null,
    observation: { planId: "web2-test", planDigest: "a".repeat(64), installationId: "test", state: "running" },
    ...part,
  };
}
