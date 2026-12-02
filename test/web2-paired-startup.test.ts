import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWeb2Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { createWeb2WizardRuntime } from "../apps/community-wizard/server/web2-runtime.ts";
import type { Web2SetupInputs } from "../apps/community-wizard/server/web2-setup.ts";
import { startPairedOperator, PairedOperatorStartupFailure } from "../deploy/linux/bootstrap-local-target.ts";
import { resumeWithWeb2Journal } from "../deploy/linux/web2-service.ts";
import { hashText } from "../packages/community/common.ts";
import { availablePort } from "./fixtures/linux-web2-installation.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

async function wizardInputs(): Promise<Web2SetupInputs> {
  const { config, profile } = await web2DirectoryFixture();
  const { communityKey, communityId, installationId, ...deployment } = profile;
  const notice = "Local startup test";
  return {
    notice, hostInstallationId: "test-host",
    policy: {
      schema: "pirate.hosted-enrollment-policy/1", pilotId: "startup", serviceOrigin: "https://hosted.example",
      deployment: { ...deployment, chainId: 6343 }, registrar: a("1"), funder: a("2"), registrarRevision: "3",
      noticeSha256: hashText(notice), inviteMaxSeconds: 900, challengeSeconds: 900, maxSafeBlockAgeSeconds: 600,
      broadcastRetrySeconds: 10, maxBroadcastAttempts: 3, registrationGas: "100000", topupGas: "21000",
      maxFeePerGas: "1", maxPriorityFeePerGas: "0", extraFeeCeiling: "0", extraFeeField: "none",
      globalCeiling: "0", communityCeiling: "0", recipientCeiling: "0", controllerInitialWei: "0", publisherInitialWei: "0",
    },
    deployment: { postingPeriod: "60", rpcUrl: "https://rpc.example", ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://hosted.example", posts: { address: a("3"), runtimeCodeHash: h("4"), deploymentBlock: "1" },
      freshness: { maxSafeBlockAgeSeconds: "600" } },
    configuration: { operatorPayments: config.operatorPayments, signingKeyId: config.feed.signingKeyId, policies: config.policies },
    async pinConfiguration() { assert.fail("unexpected pin"); },
    async transport() { assert.fail("unexpected hosted request"); },
  };
}

test("Web2 validates the retained Wizard, resumes under lease, then starts the pairing window", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web2-start-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "wizard");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(root, "index.html"), "startup test");
  const inputs = await wizardInputs();
  const clock = () => Math.floor(Date.now() / 1000);
  const original = await createWeb2Journal(directory, inputs.policy, inputs.hostInstallationId, clock);
  await original.save();
  const marker = join(directory, "web2-wizard-initialized.json");
  const journal = join(directory, "web2-wizard-original.json");
  const markerBytes = await readFile(marker), journalBytes = await readFile(journal);
  const frontPort = await availablePort(), innerPort = await availablePort();
  const secret = randomBytes(32);
  let events: string[] = [];
  let failResume = false, failClose = false, loseLease = false, held = true;
  const assertHeld = async () => { assert(held, "lost lease"); };
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  const start = () => startPairedOperator({
    installationId: "test-host", frontPort, innerPort, setup: "linux-web2", pairingSecret: secret, pairingNonceDirectory: root,
    assertHeld,
    async createRuntime(authorization) {
      const runtime = await createWeb2WizardRuntime({ ...inputs, directory, dist: root, authorization, custody: { assertHeld } });
      events.push("validated");
      return { server: runtime.server,
        async listen(port) { events.push("listen"); await runtime.listen(port); },
        async close() { events.push("close"); if (failClose) throw Error("close failed"); await runtime.close(); } };
    },
    async beforeListen() {
      events.push("resume");
      if (failResume) throw Error("resume failed");
      if (loseLease) held = false;
      offset += 6 * 60000;
    },
  });
  for (const [path, bytes] of [[marker, markerBytes], [journal, journalBytes]] as const) {
    await writeFile(path, JSON.stringify({ ...JSON.parse(bytes.toString()), policyHash: h("f") }) + "\n");
    await assert.rejects(start(), /web2_original_unreadable/);
    assert.deepEqual(events, []);
    await writeFile(path, bytes);
  }
  failResume = true;
  failClose = true;
  const failure = await start().catch(error => error);
  assert(failure instanceof PairedOperatorStartupFailure);
  assert.deepEqual(events, ["validated", "resume", "close"]);
  failClose = false;
  await failure.close();
  assert.deepEqual(events, ["validated", "resume", "close", "close"]);

  failResume = false;
  loseLease = true;
  events = [];
  await assert.rejects(start(), /lost lease/);
  assert.deepEqual(events, ["validated", "resume", "close"]);

  loseLease = false;
  held = true;
  events = [];
  const paired = await start();
  try {
    assert.deepEqual(events, ["validated", "resume", "listen"]);
    const reply = await fetch(paired.origin + "/pair", { method: "POST", redirect: "manual",
      headers: { Origin: paired.origin }, body: new URLSearchParams({ code: secret.toString("base64url") }) });
    assert.equal(reply.status, 303, "six minutes of host startup must not consume the pairing window");
    held = false;
    assert.equal((await fetch(paired.origin)).status, 403);
  } finally {
    await paired.close();
  }
});

test("a bound recovery target requires its Wizard selection even if both journal files are missing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "web2-missing-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ordinary = { bindingDirectory: directory };
  const recovery = { ...ordinary, retiredBindingPolicyFile: "/retained/policy.json", retiredBindingPolicyDigest: "a".repeat(64) };
  let resumeCalls = 0;
  const resume = async () => { resumeCalls++; };
  await resumeWithWeb2Journal(directory, recovery, resume);
  assert.equal(resumeCalls, 0);
  await writeFile(join(directory, "web2-bound-runtime.json"), "{}", { mode: 0o600 });
  await assert.rejects(resumeWithWeb2Journal(directory, recovery, resume), /web2_installation_reselection_required/);
  assert.equal(resumeCalls, 0);
  await resumeWithWeb2Journal(directory, ordinary, resume);
  assert.equal(resumeCalls, 1);
});
